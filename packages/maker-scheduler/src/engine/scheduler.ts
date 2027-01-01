import { isGitlabMrTriggerUrl, normalizePrTrigger, schedulePrTriggers } from '../pr-trigger.js';
import { EventEmitter } from 'node:events';
import { appendScheduleSleepCatchUpNote } from '../sleepCatchUpNote.js';
import type {
  Schedule,
  ScheduleRun,
  ScheduleClosureFailure,
  CreateScheduleInput,
  UpdateScheduleInput,
  ListFilter,
  SchedulerEvent,
  ScheduleFireSource,
  SchedulerInflightRun,
  SchedulerInflightRunAttribution,
  SchedulerInflightRunPolicy,
  SchedulerRuntimeSnapshot,
  SchedulerWaitingSchedule,
  ScheduleRunPhase,
  ScriptCapability,
  ScriptExecutionConfig,
  PreRunHookRunResult,
  PreRunPluginConfig,
  ScheduleMutationGuard,
  ScheduleWebhookTrigger,
  ScheduleWebhookTriggerInput,
  ScheduleRunTrigger,
  WorktreeWorkingDirFence,
} from '../types.js';
import {
  normalizePreRunPlugin,
  normalizeScheduleGroupDelivery,
  normalizeScheduleLifecycle,
  normalizeScheduleResidentConfig,
  resolveResidentConfig,
  residentConfigEquals,
  SCRIPT_CAPABILITIES,
  SCHEDULER_SUSPEND_GAP_MS,
  WORKTREE_HIBERNATING_DEFER_REASON,
} from '../types.js';
import {
  classifyPersistentPrecheckHookFailure,
  computePersistentPrecheckBackoffMs,
  isTransientPrecheckHookFailure,
  shouldEscalateTransientPrecheckFailure,
  type PersistentPrecheckFailureCategory,
} from '../precheck-transient.js';
import { isLegalPhaseTransition } from './attemptLifecycle.js';
import type { InterruptedRunClaim, ScheduleStorage } from '../interfaces/schedule-storage.js';
import { omitScheduleRemoteSource, ScheduleQueueInterruptedError, TASK_MOVING_DEFER_REASON } from '../interfaces/schedule-runner.js';
import type {
  ChildRunInput,
  FireContext,
  PreRunHookCompletionOutcome,
  ScheduleRunner,
} from '../interfaces/schedule-runner.js';
import type { Clock } from '../interfaces/clock.js';
import type { Logger } from '../interfaces/logger.js';
import { nextCronOrMonthlyFire } from './monthlyClamp.js';
import {
  DEFAULT_SCHEDULE_WEBHOOK_PRESET,
  GITHUB_APP_EVENTS,
  isManagedWebhookSource,
  normalizeScheduleWebhookSource,
  sameManagedWebhookScope,
} from '../webhook-formats.js';

function nextIntervalFire(baseMs: number, intervalMs: number, now: number): number {
  const planned = baseMs + intervalMs;
  if (planned > now) return planned;
  const skippedCycles = Math.floor((now - planned) / intervalMs) + 1;
  return planned + skippedCycles * intervalMs;
}

const OVERDUE_PHASE_PRESERVE_MS = 30_000;

function nextAutomaticIntervalFire(
  schedule: Schedule, firedAt: number, finishedAt: number, intervalMs: number,
  plannedFireAt?: number, scheduledIntervalMs?: number,
): number {
  return plannedFireAt !== undefined && scheduledIntervalMs === intervalMs
    && firedAt - plannedFireAt >= OVERDUE_PHASE_PRESERVE_MS
    && finishedAt - firedAt < intervalMs / 2
    ? nextIntervalFire(
        schedule.createdAt <= finishedAt ? schedule.createdAt : plannedFireAt,
        intervalMs,
        finishedAt + Math.floor(intervalMs / 2),
      )
    : finishedAt + intervalMs;
}

function expireWriteKey(scheduleId: string): string {
  return `expire-write:${scheduleId}`;
}

function guardReadKey(scheduleId: string): string {
  return `guard-read:${scheduleId}`;
}

function expiryReadKey(scheduleId: string): string {
  return `expiry-read:${scheduleId}`;
}

function replanKey(scheduleId: string): string {
  return `replan:${scheduleId}`;
}

const SWEEP_REQUEST_KEY = 'sweep';

function sameFireTiming(a: Schedule, b: Schedule): boolean {
  return a.cronExpr === b.cronExpr && a.timezone === b.timezone && a.intervalMs === b.intervalMs;
}

function sameSingleWatchedPr(schedule: Schedule, trigger?: ScheduleRunTrigger): boolean {
  if (trigger?.kind !== 'watch' || trigger.source !== 'pr-status' || !trigger.detail) return false;
  if (schedule.webhookTrigger) return false;
  const watched = schedulePrTriggers(schedule);
  return watched.length === 1 && watched[0]!.url.toLowerCase() === trigger.detail.toLowerCase();
}

function collectExemptRunIds(opts?: { exemptRunId?: string; exemptRunIds?: readonly string[] }): ReadonlySet<string> {
  const exempt = new Set<string>();
  if (opts?.exemptRunId) exempt.add(opts.exemptRunId);
  if (opts?.exemptRunIds) {
    for (const runId of opts.exemptRunIds) {
      if (runId) exempt.add(runId);
    }
  }
  return exempt;
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function recheckQuietConfig(schedule: Schedule): string {
  return stableJson({ ...schedule, lastFiredAt: undefined, lastFinishedAt: undefined, nextFireAt: undefined, scheduleRevision: undefined });
}

function assertScheduleMutationGuard(expected: ScheduleMutationGuard | undefined, current: Schedule): void {
  if (!expected) return;
  const expectedSchedule = { ...expected };
  delete expectedSchedule.effectiveWorkingDir;
  if (stableJson(expectedSchedule) !== stableJson(current)) {
    throw new Error('Schedule changed; refresh before executing the approved action');
  }
}

type SafeErrorKind = 'AggregateError' | 'SyntaxError' | 'TypeError' | 'RangeError' | 'ReferenceError' | 'Error' | 'Object' | 'Unknown';

const MAX_SAFE_ERROR_SUMMARY_LENGTH = 1024;
const MAX_SAFE_ERROR_DEPTH = 4;
const MAX_SAFE_ERROR_ENTRIES = 8;
const MAX_SAFE_AGGREGATE_ERRORS = 5;
const MAX_SAFE_ERRNO = 1_000_000;
const SAFE_ERROR_CODES = new Set<string>([
  'ABORT_ERR', 'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAGAIN', 'EAI_AGAIN', 'EBADF', 'EBADMSG', 'EBUSY',
  'ECANCELED', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EDESTADDRREQ', 'EDQUOT', 'EEXIST', 'EFAULT',
  'EFBIG', 'EHOSTUNREACH', 'EINTR', 'EINVAL', 'EIO', 'EISCONN', 'EISDIR', 'ELOOP', 'EMFILE', 'EMLINK',
  'EMSGSIZE', 'ENAMETOOLONG', 'ENETUNREACH', 'ENFILE', 'ENOBUFS', 'ENODEV', 'ENOENT', 'ENOMEM', 'ENOSPC',
  'ENOSYS', 'ENOTCONN', 'ENOTDIR', 'ENOTEMPTY', 'ENOTSOCK', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EPIPE',
  'EPROTO', 'ERANGE', 'EREMOTEIO', 'EROFS', 'ESHUTDOWN', 'ESTALE', 'ETIMEDOUT', 'EWOULDBLOCK', 'EXDEV',
  'SQLITE_ABORT', 'SQLITE_ABORT_ROLLBACK', 'SQLITE_AUTH', 'SQLITE_AUTH_USER', 'SQLITE_BUSY',
  'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_BUSY_TIMEOUT', 'SQLITE_CANTOPEN',
  'SQLITE_CANTOPEN_CONVPATH', 'SQLITE_CANTOPEN_DIRTYWAL', 'SQLITE_CANTOPEN_FULLPATH', 'SQLITE_CANTOPEN_ISDIR',
  'SQLITE_CANTOPEN_NOTEMPDIR', 'SQLITE_CANTOPEN_SYMLINK', 'SQLITE_CONSTRAINT', 'SQLITE_CONSTRAINT_CHECK',
  'SQLITE_CONSTRAINT_COMMITHOOK', 'SQLITE_CONSTRAINT_DATATYPE', 'SQLITE_CONSTRAINT_FOREIGNKEY',
  'SQLITE_CONSTRAINT_FUNCTION', 'SQLITE_CONSTRAINT_NOTNULL', 'SQLITE_CONSTRAINT_PINNED',
  'SQLITE_CONSTRAINT_PRIMARYKEY', 'SQLITE_CONSTRAINT_ROWID', 'SQLITE_CONSTRAINT_TRIGGER',
  'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_CONSTRAINT_VTAB', 'SQLITE_CORRUPT', 'SQLITE_CORRUPT_INDEX',
  'SQLITE_CORRUPT_SEQUENCE', 'SQLITE_CORRUPT_VTAB', 'SQLITE_DONE', 'SQLITE_EMPTY', 'SQLITE_ERROR', 'SQLITE_FORMAT',
  'SQLITE_FULL', 'SQLITE_INTERNAL', 'SQLITE_INTERRUPT', 'SQLITE_IOERR', 'SQLITE_IOERR_ACCESS', 'SQLITE_IOERR_AUTH',
  'SQLITE_IOERR_BEGIN_ATOMIC', 'SQLITE_IOERR_BLOCKED', 'SQLITE_IOERR_CHECKRESERVEDLOCK', 'SQLITE_IOERR_CLOSE',
  'SQLITE_IOERR_COMMIT_ATOMIC', 'SQLITE_IOERR_CONVPATH', 'SQLITE_IOERR_CORRUPTFS', 'SQLITE_IOERR_DATA',
  'SQLITE_IOERR_DELETE', 'SQLITE_IOERR_DELETE_NOENT', 'SQLITE_IOERR_DIR_CLOSE', 'SQLITE_IOERR_DIR_FSYNC',
  'SQLITE_IOERR_FSTAT', 'SQLITE_IOERR_FSYNC', 'SQLITE_IOERR_GETTEMPPATH', 'SQLITE_IOERR_IN_PAGE',
  'SQLITE_IOERR_LOCK', 'SQLITE_IOERR_MMAP', 'SQLITE_IOERR_NOMEM', 'SQLITE_IOERR_RDLOCK', 'SQLITE_IOERR_READ',
  'SQLITE_IOERR_ROLLBACK_ATOMIC', 'SQLITE_IOERR_SEEK', 'SQLITE_IOERR_SHMLOCK', 'SQLITE_IOERR_SHMMAP',
  'SQLITE_IOERR_SHMSIZE', 'SQLITE_IOERR_SHMOPEN', 'SQLITE_IOERR_SHORT_READ', 'SQLITE_IOERR_TRUNCATE',
  'SQLITE_IOERR_UNLOCK', 'SQLITE_IOERR_VNODE', 'SQLITE_IOERR_WRITE', 'SQLITE_LOCKED', 'SQLITE_LOCKED_SHAREDCACHE',
  'SQLITE_LOCKED_VTAB', 'SQLITE_MISMATCH', 'SQLITE_MISUSE', 'SQLITE_NOLFS', 'SQLITE_NOMEM', 'SQLITE_NOTADB',
  'SQLITE_NOTFOUND', 'SQLITE_NOTICE', 'SQLITE_OK', 'SQLITE_PERM', 'SQLITE_PROTOCOL', 'SQLITE_RANGE',
  'SQLITE_READONLY', 'SQLITE_READONLY_CANTINIT', 'SQLITE_READONLY_CANTLOCK', 'SQLITE_READONLY_DBMOVED',
  'SQLITE_READONLY_DIRECTORY', 'SQLITE_READONLY_RECOVERY', 'SQLITE_READONLY_ROLLBACK', 'SQLITE_ROW',
  'SQLITE_SCHEMA', 'SQLITE_TOOBIG', 'SQLITE_WARNING',
  'DB_RPC_CANCELLED', 'DB_TRANSPORT_NOT_SENT', 'DB_TRANSPORT_OUTCOME_UNKNOWN', 'WORKER_RPC_ERROR',
]);

function isSafeErrorRecord(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function safeErrorKind(value: unknown): SafeErrorKind {
  try {
    if (value instanceof AggregateError) return 'AggregateError';
    if (value instanceof SyntaxError) return 'SyntaxError';
    if (value instanceof TypeError) return 'TypeError';
    if (value instanceof RangeError) return 'RangeError';
    if (value instanceof ReferenceError) return 'ReferenceError';
    if (value instanceof Error) return 'Error';
  } catch {
    return 'Unknown';
  }
  return isSafeErrorRecord(value) ? 'Object' : 'Unknown';
}

function readSafeErrorField(value: object, field: PropertyKey): unknown {
  try {
    return (value as Record<PropertyKey, unknown>)[field];
  } catch {
    return undefined;
  }
}

function safeErrorCode(value: unknown): string {
  return typeof value === 'string' && SAFE_ERROR_CODES.has(value) ? value : 'UNKNOWN';
}

function safeErrorErrno(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_SAFE_ERRNO) {
    return value.toFixed(0);
  }
  return typeof value === 'string' && SAFE_ERROR_CODES.has(value) ? value : 'UNKNOWN';
}

function formatSafeErrorSummary(error: unknown): string {
  const parts: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (parts.length >= MAX_SAFE_ERROR_ENTRIES) return;
    const kind = safeErrorKind(value);
    if (depth > MAX_SAFE_ERROR_DEPTH) {
      parts.push('...');
      return;
    }
    if (isSafeErrorRecord(value)) {
      if (seen.has(value)) {
        parts.push('cycle');
        return;
      }
      seen.add(value);
    }
    const code = isSafeErrorRecord(value) ? safeErrorCode(readSafeErrorField(value, 'code')) : 'UNKNOWN';
    const errno = isSafeErrorRecord(value) ? safeErrorErrno(readSafeErrorField(value, 'errno')) : 'UNKNOWN';
    parts.push(`${kind}(code=${code}, errno=${errno})`);
    if (!isSafeErrorRecord(value)) return;
    if (kind === 'AggregateError') {
      const errors = readSafeErrorField(value, 'errors');
      if (Array.isArray(errors)) {
        const count = Math.min(errors.length, MAX_SAFE_AGGREGATE_ERRORS);
        for (let index = 0; index < count && parts.length < MAX_SAFE_ERROR_ENTRIES; index += 1) {
          let child: unknown;
          try {
            child = errors[index];
          } catch {
            child = undefined;
          }
          visit(child, depth + 1);
        }
      }
    }
    const cause = readSafeErrorField(value, 'cause');
    if (cause !== undefined) visit(cause, depth + 1);
  };
  try {
    visit(error, 0);
  } catch {
    return 'Unknown(code=UNKNOWN, errno=UNKNOWN)';
  }
  const summary = parts.join(' <- ');
  return summary.length > MAX_SAFE_ERROR_SUMMARY_LENGTH
    ? `${summary.slice(0, MAX_SAFE_ERROR_SUMMARY_LENGTH - 3)}...`
    : summary;
}

const SCRIPT_CAPABILITY_SET: ReadonlySet<ScriptCapability> = new Set(SCRIPT_CAPABILITIES);

export interface RunNowOptions {
  deferToCaller?: boolean;
  returnOnAccept?: boolean;
  internalRoutine?: true;
  canDispatch?: () => boolean;
  expectedSchedule?: ScheduleMutationGuard;
  webhook?: FireContext['webhook'];
  trigger?: ScheduleRunTrigger;
  mrObservation?: ScheduleRun['mrObservation'];
  onRunCreated?: (runId: string) => Promise<void>;
}

export type ScheduleDispatchEvent =
  | { kind: 'webhook'; webhook: NonNullable<RunNowOptions['webhook']>; onRunCreated?: RunNowOptions['onRunCreated'] }
  | { kind: 'watch'; trigger: ScheduleRunTrigger; expectedSchedule: ScheduleMutationGuard; mrObservation?: RunNowOptions['mrObservation'] };

type PreparedDispatch =
  | { kind: 'timed'; plannedFireAt?: number; scheduledIntervalMs?: number; sleepCatchUpPlannedAt?: number }
  | {
      kind: 'requested';
      persistedLastFiredAt?: number;
      options?: RunNowOptions;
      recovery?: ScheduleRun;
      runner: ScheduleRunner;
      onTurnAccepted: () => void;
      isTurnAccepted: () => boolean;
      dispatchableAtEntry: boolean;
      deletedMidWindow: boolean;
      onSettled: (wasAborted: boolean) => void;
      releaseUnownedPausedHolder: (wasAborted: boolean) => Promise<void>;
      persistentResetGenAtStart: number;
      expectedScheduleRevision?: number;
      expectedUpdatedAt: number;
      hadInMemoryBackoffAtStart?: number;
    };

type DispatchResult = { runId: string; deferred?: boolean; silenced?: boolean };

function initialDispatchRun(
  schedule: Schedule,
  runId: string,
  firedAt: number,
  triggerSource?: ScheduleRun['triggerSource'],
  mrObservation?: ScheduleRun['mrObservation'],
): ScheduleRun {
  return {
    id: runId,
    scheduleId: schedule.id,
    firedAt,
    status: 'running',
    costAttribution: schedule.executionMode === 'script' ? 'zero' : 'unavailable',
    heartbeatAt: firedAt,
    ...(triggerSource ? { triggerSource } : {}),
    ...(triggerSource === 'pr-status' && mrObservation ? { mrObservation } : {}),
  };
}

const WEBHOOK_EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

const WEBHOOK_MAX_RUNS_LIMIT = 1_000;

function normalizeWebhookMaxRuns(
  value: number | null | undefined,
  existing: number | undefined,
): number | undefined {
  if (value === undefined) return existing;
  if (value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > WEBHOOK_MAX_RUNS_LIMIT) {
    throw new Error(`invalid webhook maxRuns: must be an integer between 1 and ${WEBHOOK_MAX_RUNS_LIMIT}`);
  }
  return value;
}

function normalizeWebhookTrigger(
  input: ScheduleWebhookTriggerInput | null | undefined,
  existing: ScheduleWebhookTrigger | undefined,
  generateId: () => string,
): ScheduleWebhookTrigger | undefined {
  if (!input) return undefined;
  const source = input.source === undefined ? existing?.source : normalizeScheduleWebhookSource(input.source);
  const senderChanged = existing !== undefined && input.source !== undefined
    && (existing.source?.preset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET) !== (source?.preset ?? DEFAULT_SCHEDULE_WEBHOOK_PRESET);
  const events = Array.from(new Set(
    (input.events ?? (senderChanged ? [] : existing?.events ?? [])).map((name) => name.trim()).filter(Boolean),
  ));
  if (events.length > 32 || events.some((name) => !WEBHOOK_EVENT_NAME.test(name))) {
    throw new Error('invalid webhook event filter');
  }
  if (source?.preset === 'github-app' && events.some(name =>
    !(GITHUB_APP_EVENTS as readonly string[]).includes(name.split('.')[0]!))) {
    throw new Error('unsupported GitHub App event filter');
  }
  if (source?.preset === 'plugin' && events.length) throw new Error('plugin events choose event types per plugin source');
  const maxRuns = normalizeWebhookMaxRuns(input.maxRuns, existing?.maxRuns);
  const managedScopeChanged = existing && (isManagedWebhookSource(source) || isManagedWebhookSource(existing.source))
    && !sameManagedWebhookScope({ source, events }, existing);
  return {
    endpointId: !managedScopeChanged && existing?.endpointId || generateId(),
    ...(events.length ? { events } : {}),
    ...(source ? { source } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

function normalizeScriptConfig(
  config: ScriptExecutionConfig | null | undefined,
): ScriptExecutionConfig | undefined {
  if (!config) return undefined;
  const command = config.command.trim();
  const capabilities = Array.from(
    new Set(
      config.capabilities.filter((capability): capability is ScriptCapability =>
        SCRIPT_CAPABILITY_SET.has(capability),
      ),
    ),
  );
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : undefined;
  return { command, capabilities, ...(timeoutMs ? { timeoutMs } : {}) };
}

const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';

function validateScheduleExecutionShape(
  schedule: Pick<Schedule, 'primaryHostKey' | 'lifecycle' | 'agentKind' | 'executionMode' | 'scriptConfig' | 'workspaceKind' | 'workingDir' | 'useWorktree' | 'targetSessionId' | 'persistentSession' | 'prompt' | 'silentWhenIdle' | 'modelAgentKind' | 'modelAgentDeviceId' | 'agentDeviceId' | 'model' | 'providerId' | 'webhookTrigger' | 'prTrigger' | 'recurring' | 'manual' | 'preRunHook' | 'preRunPlugin'>,
  opts: { checkAgentPrompt: boolean } = { checkAgentPrompt: true },
): void {
  const modelDeviceId = schedule.modelAgentDeviceId ?? schedule.agentDeviceId;
  if (schedule.primaryHostKey && (modelDeviceId || (schedule.targetSessionId && !schedule.persistentSession))) {
    throw new Error('Choose a model on the tidy-up host and run it in its own task.');
  }
  if (schedule.lifecycle === 'resident') {
    if ((schedule.executionMode ?? 'agent') !== 'script') {
      throw new Error('Resident schedules require script execution mode');
    }
    if (schedule.workspaceKind !== undefined && schedule.workspaceKind !== 'project') {
      throw new Error('Resident schedules must use the project workspace');
    }
    if (schedule.preRunHook || schedule.preRunPlugin) {
      throw new Error('Resident schedules cannot use pre-run checks');
    }
  }
  if (schedule.prTrigger && schedule.webhookTrigger) throw new Error('Choose a PR trigger or a Webhook trigger');
  if (isGitlabMrTriggerUrl(schedule.prTrigger?.url) && (schedule.manual || !schedule.recurring)) {
    throw new Error('Invalid GitLab MR trigger: use recurring=true and manual=false for timed status checks.');
  }
  if ((schedule.webhookTrigger || schedule.prTrigger) && !schedule.recurring && !schedule.manual) {
    throw new Error('webhook trigger requires a recurring schedule');
  }
  if (schedule.modelAgentDeviceId === '' && (schedule.targetSessionId || schedule.persistentSession) &&
    (schedule.executionMode ?? 'agent') === 'agent' &&
    (!schedule.modelAgentKind || !schedule.model?.trim())) {
    throw new Error('Explicit scheduled Agent location for a bound task requires a Harness and model');
  }
  if (schedule.modelAgentDeviceId !== undefined && (
    typeof schedule.modelAgentDeviceId !== 'string' ||
    (schedule.modelAgentDeviceId !== '' && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.modelAgentDeviceId) ||
      !schedule.modelAgentKind || !schedule.model?.trim() || !schedule.providerId?.trim()))
  )) throw new Error('Scheduled remote model selection requires a device, Harness, model and provider');
  if (schedule.modelAgentKind != null) {
    if (!['claude-code', 'codex', 'pi', 'acp'].includes(schedule.modelAgentKind) || !schedule.model?.trim()) {
      throw new Error('Explicit scheduled model Harness requires a supported Harness and model');
    }
  }
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') {
    const boundTask = Boolean(schedule.targetSessionId);
    const boundFollowsOwnTask = boundTask && !schedule.modelAgentKind && !schedule.model?.trim();
    const boundBuiltinOverride = boundTask && schedule.modelAgentKind != null && schedule.modelAgentKind !== 'acp';
    if (!boundFollowsOwnTask && !boundBuiltinOverride) {
      if (schedule.modelAgentKind !== 'acp' || (!boundTask && schedule.agentKind !== 'acp')) {
        throw new Error('A plugin engine schedule must choose the plugin engine as its model');
      }
      if (!schedule.providerId?.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)
        || schedule.providerId.length <= PLUGIN_ENGINE_PROVIDER_PREFIX.length) {
        throw new Error('A plugin engine schedule needs providerId acp-plugin:<plugin>:<harness>');
      }
      if ((schedule.executionMode ?? 'agent') !== 'agent') {
        throw new Error('Script schedules cannot use a plugin engine');
      }
    }
  }
  if (schedule.agentDeviceId !== undefined) {
    if (typeof schedule.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.agentDeviceId)) {
      throw new Error('agentDeviceId must be a valid device id');
    }
    if (schedule.modelAgentDeviceId === undefined && (schedule.executionMode ?? 'agent') === 'script') {
      throw new Error('script execution does not support agentDeviceId');
    }
    if (schedule.modelAgentDeviceId === undefined && !schedule.model?.trim()) {
      throw new Error('agentDeviceId requires an explicit model');
    }
  }
  if ((schedule.executionMode ?? 'agent') !== 'script') {
    if (opts.checkAgentPrompt && !schedule.prompt?.trim()) {
      throw new Error('invalid schedule: prompt is required for agent execution mode');
    }
    return;
  }
  if (schedule.modelAgentDeviceId) {
    throw new Error('script execution does not support remote model sources; select a local model before switching modes');
  }
  if (!schedule.scriptConfig?.command.trim()) {
    throw new Error('script execution requires a non-empty command');
  }
  if (schedule.workspaceKind !== 'project' || !schedule.workingDir?.trim()) {
    throw new Error('script execution requires a local project workspace');
  }
  if (schedule.useWorktree || schedule.persistentSession) {
    throw new Error('script execution does not support worktrees or persistent sessions');
  }
  if (schedule.silentWhenIdle) {
    throw new Error('script execution does not support silentWhenIdle');
  }
}

export interface SchedulerOptions {
  storage: ScheduleStorage;
  runner: ScheduleRunner;
  residentDeliveryOwner?: 'scheduler' | 'runner';
  captureFireContext?: () => () => void;
  createBackgroundInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  runInBackground?: <T>(work: () => T) => T;
  canTick?: (due?: { scheduleId: string; plannedFireAt: number; lateMs: number }) => boolean | 'sleep-catch-up';
  assertScheduleAvailable?: (schedule: Schedule, operation?: 'create' | 'resume' | 'update', previous?: Schedule) => void;
  assertMutationAdmitted?: () => void;
  releaseScheduleProcesses?: (scheduleId: string, exemptRunIds: ReadonlySet<string>) => Promise<void>;
  noteMutationCommitted?: () => void;
  beforeAutomaticTimers?: (active: Iterable<Schedule>) => Promise<void>;
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  clock?: Clock;
  logger?: Logger;
  tickIntervalMs?: number;
  generateId?: () => string;
  isManagedWorkspaceDir?: (dir: string) => boolean;
  resolvePreRunPlugin?: (pluginId: string) => string;
  validateModelSelection?: (schedule: Schedule, previous?: Schedule) => Promise<void>;
  validateTargetSession?: (
    targetSessionId: string,
    operation: 'create' | 'update' | 'fire',
    selection: Pick<Schedule, 'modelAgentKind' | 'modelAgentDeviceId' | 'primaryHostKey' | 'model' | 'providerId' | 'effort' | 'fastMode' | 'source' | 'persistentSession' | 'executionMode' | 'modelGroup'>,
  ) => Promise<void>;
  passive?: boolean;
  maxConcurrentRuns?: number;
  getMaxConcurrentRuns?: () => number;
  maxConcurrentPrechecks?: number;
  runStallMs?: number;
  runStallAbortGraceMs?: number;
  suspendGapMs?: number;
  didSystemSuspendSince?: (sinceMs: number) => boolean | undefined;
  notifyForcedFailure?: (input: {
    scheduleId: string;
    runId: string;
    errorMsg: string;
    autoPaused?: boolean;
    permissionBlocks?: { count: number; tools: string[] };
  }) => Promise<void> | void;
  instanceId?: string;
  processId?: number;
  preGateStorageTimeoutMs?: number;
}

const DEFAULT_TICK_MS = 1_000;

export const DEFAULT_MAX_CONCURRENT_RUNS = 8;

export const DEFAULT_MAX_CONCURRENT_PRECHECKS = 24;

export const MAX_NEXT_CHECK_AHEAD_MS = 24 * 60 * 60_000;

const HISTORY_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const EXPIRED_SCHEDULE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const EXPIRED_SCHEDULE_BATCH_SIZE = 16;
const SKIPPED_RUN_RETENTION_MS = 8 * 24 * 60 * 60_000;
const SKIPPED_RUN_KEEP_PER_SCHEDULE = 50;

export const GATE_LOG_THROTTLE_MS = 30_000;

export const GATE_LOG_HEARTBEAT_MS = 5 * 60_000;

const DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS = 5_000;

const PRE_GATE_TIMEOUT_LOG_THROTTLE_MS = 30_000;

const MAX_WEBHOOK_DEFERRED_FAILURE_LOG_KEYS = 64;

type WebhookDeferredFailureStage = 'write' | 'delete-run' | 'reschedule';

interface WebhookDeferredFailureLogEntry {
  scheduleId: string;
  stage: WebhookDeferredFailureStage;
  lastLogAt: number;
  suppressed: number;
}

class StorageAwaitTimeoutError extends Error {
  constructor(readonly phase: string) {
    super(`storage await timed out in pre-gate phase: ${phase}`);
    this.name = 'StorageAwaitTimeoutError';
  }
}

async function withStorageTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  phase: string,
): Promise<T> {
  const ms = Math.min(Math.max(1, Math.floor(timeoutMs)), 2_147_483_647);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const guarded = promise.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    const outcome = await Promise.race([
      guarded,
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms);
      }),
    ]);
    if ('timedOut' in outcome) throw new StorageAwaitTimeoutError(phase);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function preGateRemaining(deadline: number): number {
  return deadline - Date.now();
}

const LONG_RUNNING_DIAGNOSTIC_MS = 10 * 60_000;

export const RUN_STALL_MS = 60 * 60_000;

export const RUN_STALL_ABORT_GRACE_MS = 60_000;

export const RUN_HEARTBEAT_INTERVAL_MS = 15_000;

export const RUN_HEARTBEAT_STALE_MS = 60_000;

export const STARTUP_MISFIRE_GRACE_MS = 5 * 60_000;

const SUSPEND_GAP_MS = SCHEDULER_SUSPEND_GAP_MS;

export const RUN_LEGACY_STALE_MS = 2 * 60 * 60 * 1000;

const DB_SYNC_INTERVAL_MS = 30_000;

const MAX_OUTSTANDING_STORAGE_REQUESTS = 3;

const OUTSTANDING_REQUEST_ORPHAN_MS = 10 * 60_000;

const OUTSTANDING_PROBE_BASE_MS = 5 * 60_000;

const OUTSTANDING_PROBE_MAX_MS = 30 * 60_000;

const MAX_OUTSTANDING_PROBES = 2;

type ScheduleRowStorage = Pick<ScheduleStorage, 'get' | 'update'>;

function replanRowStorage(storage: ScheduleStorage): ScheduleRowStorage {
  const withLimit = storage.withReplanRequestLimit?.bind(storage);
  if (!withLimit) return storage;
  const limit = MAX_OUTSTANDING_STORAGE_REQUESTS + MAX_OUTSTANDING_PROBES;
  return {
    get: id => withLimit(id, limit, () => storage.get(id)),
    update: (...args) => withLimit(args[0], limit, () => storage.update(...args)),
  };
}

interface StalledClaimPlan {
  scheduleId: string;
  runId: string;
  startedAt: number;
  source: ScheduleFireSource;
}

interface ReplanAttempt extends StalledClaimPlan {
  issueSeq: number;
  generation: number;
}

interface ReplanWriteReceipt {
  value: number;
  issueSeq: number;
  generation: number;
  identity: string;
}

interface InflightAttempt extends SchedulerInflightRun {
  recoveredStandaloneSessionId?: string;
  precheckOnly?: boolean;
  bypassExecutionSlotGate?: boolean;
  scheduleAttributed?: boolean;
  targetSessionId?: string;
  workingDir?: string;
  degradedPrUrls?: Set<string> | true;
  completionNotificationRequested?: boolean;
  lastLongRunningLogAt?: number;
  stallAbortedAt?: number;
  controllerRegistered?: boolean;
  storageStallLoggedAt?: number;
  finalizingSince?: number;
  runnerNotifiedFailure?: boolean;
  forceReleaseOwnsCleanup?: boolean;
}

interface InflightRunDiagnostic extends SchedulerInflightRun {
  durationMs: number;
}

export function normalizeScheduleModelGroup(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('modelGroup must be a model group id');
  const id = value.trim();
  if (id.length > 64) throw new Error('modelGroup is not a model group id');
  return id || undefined;
}

const DEFER_ESCALATION_MAX_RETRY_MS = 15 * 60_000;
const DEFER_WARN_FIRST_COUNT = 5;
const DEFER_WARN_EVERY_COUNT = 10;
const MAX_CONSECUTIVE_PERMISSION_BLOCKS = 2;

function computeDeferredRetryMs(baseRetryMs: number, consecutiveCount: number): number {
  const safeBase = Math.max(1, baseRetryMs);
  if (consecutiveCount <= 3) return safeBase;
  const multiplier = consecutiveCount <= 6 ? 2 : consecutiveCount <= 10 ? 4 : 10;
  return Math.max(safeBase, Math.min(safeBase * multiplier, DEFER_ESCALATION_MAX_RETRY_MS));
}

export class Scheduler extends EventEmitter {
  private readonly storage: ScheduleStorage;
  private readonly replanStorage: ScheduleRowStorage;
  private readonly runner: ScheduleRunner;
  private readonly residentDeliveryOwner: 'scheduler' | 'runner';
  private readonly captureFireContext?: () => () => void;
  private readonly createBackgroundInterval: NonNullable<SchedulerOptions['createBackgroundInterval']>;
  private readonly runInBackground: NonNullable<SchedulerOptions['runInBackground']>;
  private readonly canTick?: SchedulerOptions['canTick'];
  private readonly assertScheduleAvailable?: SchedulerOptions['assertScheduleAvailable'];
  private readonly assertMutationAdmitted?: SchedulerOptions['assertMutationAdmitted'];
  private readonly releaseScheduleProcesses?: SchedulerOptions['releaseScheduleProcesses'];
  private readonly noteMutationCommitted?: SchedulerOptions['noteMutationCommitted'];
  private readonly beforeAutomaticTimers?: SchedulerOptions['beforeAutomaticTimers'];
  private readonly canManageAutomaticSchedule?: SchedulerOptions['canManageAutomaticSchedule'];
  private readonly clock: Clock;
  private readonly logger?: Logger;
  private readonly tickIntervalMs: number;
  private readonly generateId: () => string;

  private readonly activeSchedules = new Map<string, Schedule>();
  private readonly consecutiveDeferrals = new Map<string, { count: number; firstAt: number; lastReason?: string }>();
  private readonly consecutivePermissionBlocks = new Map<string, { count: number; tools: string[] }>();
  private readonly persistentPrecheck = new Map<string, {
    generation: number;
    state?: {
      category: PersistentPrecheckFailureCategory;
      count: number;
      firstAt: number;
      backoffUntil?: number;
    };
  }>();
  private readonly pendingExpireWrites = new Map<string, {
    version: number;
    update: Promise<Schedule | null>;
  }>();
  private readonly outstandingRequests = new Map<string, Set<{ issuedAt: number }>>();
  private readonly outstandingOrphans = new Map<string, Set<{ issuedAt: number }>>();
  private readonly outstandingProbes = new Map<string, { nextProbeAt: number; backoffMs: number }>();
  private lastStorageResponseAt = 0;
  private lifecycleGeneration = 0;
  private readonly scheduleMutationTails = new Map<string, Promise<void>>();
  private readonly pendingProcessReleases = new Map<string, ReadonlySet<string>>();
  private readonly processReleaseAttempts = new Set<string>();
  private readonly pendingResidentReleases = new Map<string, { schedule: Schedule }>();
  private readonly residentReleaseFlights = new Map<string, Promise<void>>();
  private readonly residentReleaseRetries = new Map<string, number>();
  private readonly residentReleaseRetryAttempts = new Set<string>();
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopRequested = false;
  private heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private sweepBlockedUntil = 0;
  private lastHeartbeatAt = 0;

  private readonly inflightControllers = new Map<string, AbortController>();
  private readonly inflightByschedule = new Map<string, Set<string>>();
  private readonly silencedRuns = new Set<string>();
  private readonly residentEnsureControllers = new Map<string, Set<AbortController>>();
  private readonly residentExecutorHolders = new Map<string, Schedule>();
  private readonly claimTeardownAbortedRunIds = new Set<string>();
  private readonly automaticRunNowLoading = new Set<string>();

  private readonly residentTeardownFences = new Map<string, number>();

  private enterResidentTeardownFence(id: string): void {
    this.residentTeardownFences.set(id, (this.residentTeardownFences.get(id) ?? 0) + 1);
  }

  private exitResidentTeardownFence(id: string): void {
    const depth = (this.residentTeardownFences.get(id) ?? 0) - 1;
    if (depth <= 0) this.residentTeardownFences.delete(id);
    else this.residentTeardownFences.set(id, depth);
  }
  private readonly quietFailedRuns = new Set<string>();
  private readonly sessionIdToRunId = new Map<string, string>();
  private readonly runIdToSessionId = new Map<string, string>();
  private readonly runIdToBoundSessionId = new Map<string, string>();

  private readonly notifyForcedFailureHook?: SchedulerOptions['notifyForcedFailure'];
  private readonly isManagedWorkspaceDir?: (dir: string) => boolean;
  private readonly resolvePreRunPlugin?: (pluginId: string) => string;
  private readonly validateTargetSession?: SchedulerOptions['validateTargetSession'];
  private readonly validateModelSelection?: SchedulerOptions['validateModelSelection'];
  private readonly passive: boolean;
  private lastDbSyncAt = 0;
  private listActiveGeneration = 0;
  private listActiveFailed = false;
  private readonly guardReadIssueTokens = new Map<string, object>();

  private readonly maxConcurrentRuns: number;
  private readonly getMaxConcurrentRuns?: () => number;
  private readonly maxConcurrentPrechecks: number;
  private nextExpiredPruneAt = 0;
  private expiredPruneBarrier: Promise<void> | undefined;
  private lastSkippedPruneAt = 0;
  private inFlightSkippedPrune = false;
  private readonly runStallMs: number;
  private readonly runStallAbortGraceMs: number;
  private readonly suspendGapMs: number;
  private readonly didSystemSuspendSince?: (sinceMs: number) => boolean | undefined;
  private readonly schedulerInstanceId: string;
  private readonly processId?: number;
  private readonly preGateStorageTimeoutMs: number;
  private lastPreGateTimeoutLogAt = 0;
  private lastExpireWriteBackoffLogAt = 0;
  private readonly inflightAttempts = new Map<string, InflightAttempt>();
  private readonly attemptSettlements = new Map<string, Promise<void>>();
  private readonly automaticDispatchSchedules = new Map<string, Schedule>();
  private readonly manualContinuations = new Map<string, string | null>();
  private readonly waitingSchedules = new Map<string, SchedulerWaitingSchedule>();
  private lastGateLogAt: number | null = null;
  private lastGateLogSignature: string | null = null;
  private gateLogSuppressedCount = 0;
  private lastGateLogSuppressedAt: number | null = null;
  private readonly webhookDeferredFailureLogs = new Map<string, WebhookDeferredFailureLogEntry>();
  private readonly abandonedRuns = new Set<string>();
  private readonly schedulesWithKnownCleanCheck = new Set<string>();
  private readonly pendingReplans = new Map<string, StalledClaimPlan>();
  private readonly replanLatestIssue = new Map<string, number>();
  private readonly replanWriteReceipts = new Map<string, ReplanWriteReceipt[]>();
  private replanIssueSeq = 0;
  private readonly pendingExpireReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  private readonly inFlightReplans = new Map<string, {
    startedAt: number;
    attempt: Promise<void>;
    generation: number;
  }>();
  private readonly inFlightGuardReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  private inFlightSweep: { sweep: Promise<void>; generation: number } | undefined;
  private readonly invalidScheduleIds = new Set<string>();
  private readonly workingDirFences = new Set<WorktreeWorkingDirFence>();
  private readonly pendingScheduleWrites = new Set<Promise<unknown>>();

  constructor(opts: SchedulerOptions) {
    super();
    this.storage = opts.storage;
    this.replanStorage = replanRowStorage(opts.storage);
    this.runner = opts.runner;
    this.residentDeliveryOwner = opts.residentDeliveryOwner ?? 'scheduler';
    this.captureFireContext = opts.captureFireContext;
    this.runInBackground = opts.runInBackground ?? ((work) => work());
    this.createBackgroundInterval = opts.createBackgroundInterval
      ? (callback, delayMs) => this.runInBackground(() => opts.createBackgroundInterval!(callback, delayMs))
      : (callback, delayMs) => this.runInBackground(() => setInterval(callback, delayMs));
    this.canTick = opts.canTick;
    this.assertScheduleAvailable = opts.assertScheduleAvailable;
    this.assertMutationAdmitted = opts.assertMutationAdmitted;
    this.releaseScheduleProcesses = opts.releaseScheduleProcesses;
    this.noteMutationCommitted = opts.noteMutationCommitted;
    this.beforeAutomaticTimers = opts.beforeAutomaticTimers;
    this.canManageAutomaticSchedule = opts.canManageAutomaticSchedule;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.logger = opts.logger;
    this.tickIntervalMs = opts.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.generateId = opts.generateId ?? defaultGenerateId;
    this.isManagedWorkspaceDir = opts.isManagedWorkspaceDir;
    this.resolvePreRunPlugin = opts.resolvePreRunPlugin;
    this.validateTargetSession = opts.validateTargetSession;
    this.validateModelSelection = opts.validateModelSelection;
    this.notifyForcedFailureHook = opts.notifyForcedFailure;
    this.passive = opts.passive ?? false;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS);
    this.getMaxConcurrentRuns = opts.getMaxConcurrentRuns;
    this.maxConcurrentPrechecks = Math.max(
      1,
      opts.maxConcurrentPrechecks ?? DEFAULT_MAX_CONCURRENT_PRECHECKS,
    );
    this.runStallMs = opts.runStallMs ?? RUN_STALL_MS;
    this.runStallAbortGraceMs = Math.max(
      0,
      opts.runStallAbortGraceMs ?? RUN_STALL_ABORT_GRACE_MS,
    );
    this.suspendGapMs = Math.max(0, opts.suspendGapMs ?? SUSPEND_GAP_MS);
    this.didSystemSuspendSince = opts.didSystemSuspendSince;
    this.schedulerInstanceId = opts.instanceId ?? `scheduler-${defaultGenerateId()}`;
    this.processId = opts.processId;
    this.preGateStorageTimeoutMs =
      typeof opts.preGateStorageTimeoutMs === 'number' &&
      Number.isFinite(opts.preGateStorageTimeoutMs) &&
      opts.preGateStorageTimeoutMs > 0
        ? Math.min(Math.max(1, Math.floor(opts.preGateStorageTimeoutMs)), 2_147_483_647)
        : DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS;
  }

  private normalizeManagedWorkingDir<
    T extends { workingDir?: string; workspaceKind?: Schedule['workspaceKind'] },
  >(input: T): T {
    const dir = (input.workingDir ?? '').trim();
    if (!dir || !this.isManagedWorkspaceDir?.(dir)) return input;
    return { ...input, workingDir: undefined, workspaceKind: 'dialogue' };
  }

  private async ensureResidentExecutorForFire(
    schedule: Schedule,
    outerSignal: AbortSignal,
    warmup = false,
  ): Promise<void> {
    if (this.passive) {
      throw new Error('Resident schedules cannot run on a passive instance');
    }
    if (this.pendingResidentReleases.has(schedule.id) || this.pendingProcessReleases.has(schedule.id)) {
      throw new Error('Scheduler process release is pending');
    }
    if (!this.runner.ensureResidentExecutor) {
      throw new Error('Resident executor is not ready: runner does not implement ensureResidentExecutor');
    }
    const config = resolveResidentConfig(schedule.residentConfig);
    const capMs = warmup ? config.startTimeoutMs : config.eventHardCapMs;
    const controller = new AbortController();
    const { id } = schedule;
    let controllers = this.residentEnsureControllers.get(id);
    if (!controllers) {
      controllers = new Set();
      this.residentEnsureControllers.set(id, controllers);
    }
    controllers.add(controller);
    const settle = () => {
      const set = this.residentEnsureControllers.get(id);
      if (!set || !set.delete(controller)) return;
      if (set.size === 0) this.residentEnsureControllers.delete(id);
    };
    const abortPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('resident executor ensure aborted')), { once: true });
    });
    abortPromise.catch(() => {});
    const onAbort = () => controller.abort();
    if (outerSignal.aborted) onAbort();
    else outerSignal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) {
      settle();
      throw await abortPromise;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hookPromise: ReturnType<NonNullable<ScheduleRunner['ensureResidentExecutor']>> | undefined;
    try {
      hookPromise = this.runner.ensureResidentExecutor({ schedule, config, signal: controller.signal });
      void hookPromise.then(settle, settle);
      const ensured = await Promise.race([
        hookPromise,
        abortPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Resident executor is not ready within ${capMs}ms`));
          }, capMs);
        }),
      ]);
      this.residentExecutorHolders.set(id, schedule);
      return ensured;
    } catch (err) {
      if (hookPromise) {
        void hookPromise.then(() => {
          if (this.residentExecutorHolders.has(id)) return;
          if (this.residentEnsureControllers.get(id)?.size) return;
          void this.releaseResidentExecutorQuiet(schedule);
        }, () => {});
      } else {
        settle();
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      outerSignal.removeEventListener('abort', onAbort);
    }
  }

  private async prepareResidentFire(schedule: Schedule, signal: AbortSignal): Promise<void> {
    if (schedule.lifecycle !== 'resident') return;
    if (this.residentDeliveryOwner === 'runner') {
      if (this.passive) throw new Error('Resident schedules cannot run on a passive instance');
      this.residentExecutorHolders.set(schedule.id, schedule);
      return;
    }
    await this.ensureResidentExecutorForFire(schedule, signal);
    if (signal.aborted) throw new Error('resident executor wait aborted');
  }

  private ensureResidentExecutorQuiet(schedule: Schedule): Promise<void> {
    return this.ensureResidentExecutorForFire(schedule, new AbortController().signal, true)
      .catch((err) => {
        this.logger?.warn?.('scheduler: resident executor ensure failed', {
          scheduleId: schedule.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private canWarmResident(schedule: Schedule): boolean {
    return schedule.status === 'active' && schedule.lifecycle === 'resident' &&
      !this.pendingResidentReleases.has(schedule.id) && !this.pendingProcessReleases.has(schedule.id) &&
      this.canManageAutomaticSchedule?.(schedule) !== false;
  }

  private abortResidentEnsure(scheduleId: string): void {
    const controllers = this.residentEnsureControllers.get(scheduleId);
    if (!controllers) return;
    this.residentEnsureControllers.delete(scheduleId);
    for (const controller of controllers) {
      controller.abort();
    }
  }

  private async releaseProcesses(id: string, exempt?: ReadonlySet<string>): Promise<void> {
    const previous = this.pendingProcessReleases.get(id);
    const preserved = exempt === undefined && previous
      ? previous
      : new Set(previous && exempt ? [...exempt].filter(runId => previous.has(runId)) : exempt ?? []);
    this.pendingProcessReleases.set(id, preserved);
    await this.abortInflightAndWait(id, preserved);
    await this.releaseScheduleProcesses?.(id, preserved);
    if (this.pendingProcessReleases.get(id) === preserved) this.pendingProcessReleases.delete(id);
  }

  private retireProcesses(row: Schedule | undefined | null): void {
    if (!row || row.status !== 'expired' || !this.releaseScheduleProcesses) return;
    const id = row.id;
    this.pendingProcessReleases.set(id, new Set());
    this.retryProcessRelease(id);
  }

  private retryProcessRelease(id: string): void {
    if (this.processReleaseAttempts.has(id)) return;
    this.processReleaseAttempts.add(id);
    let attempted: ReadonlySet<string> | undefined;
    void this.serializeScheduleMutation(id, async () => {
      attempted = this.pendingProcessReleases.get(id);
      if (attempted) await this.releaseProcesses(id);
    }).catch(error => {
      this.logger?.warn?.('scheduler: process release failed', { scheduleId: id, error: String(error) });
    }).finally(() => {
      this.processReleaseAttempts.delete(id);
      const pending = this.pendingProcessReleases.get(id);
      if (pending && pending !== attempted) this.retryProcessRelease(id);
    });
  }

  private retireResident(row: Schedule | undefined | null, settlingRunId?: string): void {
    if (!row || row.lifecycle !== 'resident' || row.status !== 'expired') return;
    this.abortResidentEnsure(row.id);
    void this.abortInflightAndWait(row.id, settlingRunId ? new Set([settlingRunId]) : new Set()).then(() => {
      const current = this.activeSchedules.get(row.id);
      if (current && current.status !== 'expired') return;
      const pending = { schedule: row };
      this.pendingResidentReleases.set(row.id, pending);
      void this.serializeScheduleMutation(row.id, async () => {
        const latest = this.activeSchedules.get(row.id);
        if (latest && latest.status !== 'expired') {
          if (this.pendingResidentReleases.get(row.id) === pending) this.pendingResidentReleases.delete(row.id);
          return;
        }
        try {
          await this.releaseResidentExecutor(row, true);
          this.residentReleaseRetries.delete(row.id);
        } catch (error) {
          this.residentReleaseRetries.set(row.id, this.clock.now() + 30_000);
          this.logger?.warn?.('scheduler: resident executor release failed', { scheduleId: row.id, error: String(error) });
        }
      });
    });
  }

  private async releaseResidentExecutor(schedule: Schedule, bestEffort = false): Promise<void> {
    const controller = new AbortController();
    const graceMs = resolveResidentConfig(schedule.residentConfig).stopGraceMs;
    const capMs = bestEffort ? graceMs : graceMs + Math.min(graceMs, 2_000) + 2_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Resident executor stop unconfirmed after ${capMs}ms`));
        controller.abort();
      }, capMs);
    });
    try {
      for (;;) {
        const flight = this.residentReleaseFlights.get(schedule.id);
        if (!flight) break;
        await Promise.race([flight.catch(() => {}), timeoutPromise]);
        if (!this.pendingResidentReleases.has(schedule.id)) return;
      }
      const release = { schedule };
      this.pendingResidentReleases.set(schedule.id, release);
      let flight: Promise<void>;
      try {
        flight = Promise.resolve(this.runner.releaseResidentExecutor?.({ schedule, signal: controller.signal }));
      } catch (error) {
        flight = Promise.reject(error);
      }
      this.residentReleaseFlights.set(schedule.id, flight);
      void flight.then(() => {
        this.residentExecutorHolders.delete(schedule.id);
        if (this.pendingResidentReleases.get(schedule.id) === release) this.pendingResidentReleases.delete(schedule.id);
      }).catch(() => {}).finally(() => {
        if (this.residentReleaseFlights.get(schedule.id) === flight) this.residentReleaseFlights.delete(schedule.id);
      });
      await Promise.race([flight, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private releaseResidentExecutorQuiet(schedule: Schedule): Promise<void> {
    return this.releaseResidentExecutor(schedule, true).catch((err) => {
      this.logger?.warn?.('scheduler: resident executor release failed', {
        scheduleId: schedule.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.stopRequested = false;
    this.invalidScheduleIds.clear();
    if (this.passive) {
      this.started = true;
      this.logger?.info?.('scheduler: started in passive mode (auto-fire disabled for this instance)');
      return;
    }
    const startNow = this.clock.now();
    try {
      const affected = await this.storage.markRunningAsInterrupted(
        startNow - RUN_HEARTBEAT_STALE_MS,
      );
      if (affected.length > 0) {
        this.logger?.info?.(
          `scheduler: marked ${affected.length} stale running run(s) as interrupted`,
        );
      }
    } catch (err) {
      this.logger?.error?.('scheduler: markRunningAsInterrupted failed', err);
    }
    this.sweepBlockedUntil = startNow + RUN_HEARTBEAT_STALE_MS;
    const actives = await this.storage.listActive();
    const now = this.clock.now();
    this.lastTickAt = now;
    for (const sch of actives) {
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      if (await this.expireSchedule(sch, this.clock.now())) continue;
      let current = sch;
      let next: number | undefined;
      const unfinishedOnce = await this.hasUnfinishedOnceClaim(current);
      if (current.recurring && current.nextFireAt === undefined &&
        await this.storage.hasFreshRunningRuns(current.id, now - RUN_HEARTBEAT_STALE_MS)) {
        this.activeSchedules.set(current.id, current);
        continue;
      }
      try {
        next = unfinishedOnce ? undefined : computeNextFireAt(current, now, { preserveRecentMisfire: true });
        this.invalidScheduleIds.delete(current.id);
      } catch (err) {
        this.logger?.warn?.('scheduler: skipped invalid active schedule during startup', {
          scheduleId: current.id,
          error: String(err),
        });
        this.invalidScheduleIds.add(current.id);
        try {
          const updated = await this.storage.update(current.id, { nextFireAt: undefined });
          current = updated ?? { ...current, nextFireAt: undefined };
        } catch (clearErr) {
          current = { ...current, nextFireAt: undefined };
          this.logger?.warn?.('scheduler: failed to clear invalid schedule nextFireAt', {
            scheduleId: current.id,
            error: String(clearErr),
          });
        }
        this.activeSchedules.set(current.id, current);
        continue;
      }
      if (next !== current.nextFireAt) {
        const updated = await this.storage.update(current.id, { nextFireAt: next });
        if (updated) current = updated;
        else current = { ...current, nextFireAt: next };
      }
      this.activeSchedules.set(current.id, current);
    }
    try {
      await this.beforeAutomaticTimers?.(this.activeSchedules.values());
    } catch (error) {
      this.logger?.warn?.('scheduler: startup notice failed', error);
    }
    for (const schedule of this.activeSchedules.values()) {
      if (schedule.lifecycle === 'resident') {
        void this.ensureResidentExecutorQuiet(schedule);
      }
    }
    this.lastDbSyncAt = now;
    const tickHandle = this.createBackgroundInterval(() => {
      if (this.tickHandle !== tickHandle) return;
      this.tick().catch((err) => this.logger?.error?.('scheduler tick error', err));
    }, this.tickIntervalMs);
    this.tickHandle = tickHandle;
    this.started = true;
  }

  private async hasUnfinishedOnceClaim(schedule: Schedule): Promise<boolean> {
    return !schedule.manual && !schedule.recurring && schedule.nextFireAt === undefined &&
      schedule.lastFiredAt === undefined && await this.storage.hasUnfinishedRuns(schedule.id);
  }

  async stop(options?: { interrupted?: boolean }): Promise<void> {
    this.stopRequested = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    this.started = false;
    const interrupted = options?.interrupted
      ? [...this.inflightAttempts.values()].filter((run) =>
          run.phase !== 'finalizing' && this.runIdToSessionId.has(run.runId) &&
          !this.abandonedRuns.has(run.runId))
      : [];
    for (const run of interrupted) this.abandonedRuns.add(run.runId);
    for (const controller of this.inflightControllers.values()) {
      try { controller.abort(); } catch (err) {
        this.logger?.warn?.('scheduler.stop: controller.abort threw', err);
      }
    }
    const residentById = new Map<string, Schedule>();
    for (const s of [...this.activeSchedules.values(), ...this.automaticDispatchSchedules.values(), ...this.residentExecutorHolders.values(),
      ...[...this.pendingResidentReleases.values()].map(pending => pending.schedule)]) {
      if (s.lifecycle === 'resident') residentById.set(s.id, s);
    }
    const residentStopTargets = [...residentById.values()];
    for (const schedule of residentStopTargets) this.abortResidentEnsure(schedule.id);
    await Promise.all(residentStopTargets.map((schedule) => this.abortInflightAndWait(schedule.id, new Set())));
    for (const [holderId, holder] of this.residentExecutorHolders) residentById.set(holderId, holder);
    for (const pendingId of this.residentEnsureControllers.keys()) this.abortResidentEnsure(pendingId);
    const residentReleases = await Promise.allSettled(
      [...residentById.values()].map(schedule => this.releaseResidentExecutor(schedule, true)),
    );
    if (options?.interrupted) {
      for (const attempt of [...this.inflightAttempts.values()]) {
        if (attempt.phase === 'finalizing') continue;
        this.unregisterInflight(attempt.scheduleId, attempt.runId);
        this.silencedRuns.delete(attempt.runId);
        this.quietFailedRuns.delete(attempt.runId);
        this.finishInflightAttempt(attempt.runId);
      }
      const remaining = await this.waitForRunSettlement(() => this.inflightAttempts.size);
      if (remaining > 0) {
        this.logger?.warn?.('scheduler.stop: terminal storage writes did not settle before the shutdown wait budget', { remaining });
      }
    }
    if (this.inflightAttempts.size > 0) {
      const now = this.clock.now();
      this.logger?.info?.('scheduler: releasing in-flight runs on stop', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        inFlightBefore: this.inflightAttempts.size,
        inFlightAfter: 0,
        runs: this.describeInflightRuns(now),
      });
    }
    this.inflightAttempts.clear();
    this.waitingSchedules.clear();
    this.resetGateLogState({ resetThrottle: true });
    this.lastPreGateTimeoutLogAt = 0;
    this.lastExpireWriteBackoffLogAt = 0;
    this.inflightControllers.clear();
    this.inflightByschedule.clear();
    this.attemptSettlements.clear();
    this.consecutiveDeferrals.clear();
    this.consecutivePermissionBlocks.clear();
    this.persistentPrecheck.clear();
    this.stopHeartbeatLoopIfIdle();
    this.sessionIdToRunId.clear();
    this.runIdToSessionId.clear();
    this.runIdToBoundSessionId.clear();
    this.silencedRuns.clear();
    this.quietFailedRuns.clear();
    this.activeSchedules.clear();
    this.residentTeardownFences.clear();
    this.lifecycleGeneration += 1;
    this.nextExpiredPruneAt = 0;
    this.pendingExpireWrites.clear();
    this.outstandingRequests.clear();
    this.outstandingOrphans.clear();
    this.lastStorageResponseAt = 0;
    this.pendingExpireReads.clear();
    this.inFlightReplans.clear();
    this.replanLatestIssue.clear();
    this.replanWriteReceipts.clear();
    this.outstandingProbes.clear();
    this.inFlightSweep = undefined;
    this.inFlightGuardReads.clear();
    this.guardReadIssueTokens.clear();
    this.schedulesWithKnownCleanCheck.clear();
    this.listActiveFailed = false;
    this.emitRuntimeState();
    await Promise.all(interrupted.map(async (run) => {
      await this.storage.updateRun(run.runId, {
        status: 'interrupted',
        finishedAt: this.clock.now(),
        errorMsg: 'app restarted',
      });
      this.emitEvent({ type: 'changed', scheduleId: run.scheduleId });
    }));
    const unconfirmed = residentReleases.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (unconfirmed.length) throw new AggregateError(unconfirmed.map(result => result.reason), 'Resident executor release was not confirmed');
  }

  async tick(): Promise<void> {
    if (this.canTick?.() === false) return;
    for (const id of this.pendingProcessReleases.keys()) this.retryProcessRelease(id);
    const tickHandle = this.tickHandle;
    const now = this.clock.now();
    for (const [id, nextAt] of this.residentReleaseRetries) {
      if (!this.pendingResidentReleases.has(id)) {
        this.residentReleaseRetries.delete(id);
        continue;
      }
      if (now < nextAt || this.residentReleaseRetryAttempts.has(id)) continue;
      this.residentReleaseRetryAttempts.add(id);
      this.residentReleaseRetries.set(id, now + 30_000);
      void this.serializeScheduleMutation(id, async () => {
        const pending = this.pendingResidentReleases.get(id);
        if (!pending) return;
        try {
          await this.releaseResidentExecutor(pending.schedule, true);
          this.residentReleaseRetries.delete(id);
        } catch (error) {
          this.residentReleaseRetries.set(id, this.clock.now() + 30_000);
          this.logger?.warn?.('scheduler: resident executor release failed', { scheduleId: id, error: String(error) });
        }
      }).finally(() => this.residentReleaseRetryAttempts.delete(id));
    }
    const preGateDeadline = Date.now() + this.preGateStorageTimeoutMs;
    if (this.lastTickAt > 0 && now - this.lastTickAt > SUSPEND_GAP_MS) {
      this.sweepBlockedUntil = now + RUN_HEARTBEAT_STALE_MS;
    }
    this.lastTickAt = now;
    if (now - this.lastDbSyncAt >= DB_SYNC_INTERVAL_MS) {
      this.lastDbSyncAt = now;
      try {
        const dispatchSnapshots = new Map(this.automaticDispatchSchedules);
        let actives: Schedule[] | undefined;
        let listActiveTimeout: StorageAwaitTimeoutError | undefined;
        try {
          actives = await withStorageTimeout(
            this.storage.listActive(),
            Math.max(1, preGateRemaining(preGateDeadline)),
            'listActive',
          );
        } catch (err) {
          if (!(err instanceof StorageAwaitTimeoutError)) {
            this.listActiveFailed = true;
            throw err;
          }
          listActiveTimeout = err;
        }
        if (this.tickHandle !== tickHandle) return;
        if (actives) {
          if (this.listActiveFailed) {
            this.listActiveGeneration += 1;
            this.listActiveFailed = false;
          }
          this.lastStorageResponseAt = now;
          const previousSchedules = new Map(this.activeSchedules);
          this.activeSchedules.clear();
          const activeIds = new Set(actives.map((sch) => sch.id));
          for (const scheduleId of this.invalidScheduleIds) {
            if (!activeIds.has(scheduleId)) this.invalidScheduleIds.delete(scheduleId);
          }
          let deferralsChanged = false;
          for (const scheduleId of this.consecutiveDeferrals.keys()) {
            if (!activeIds.has(scheduleId) && this.consecutiveDeferrals.delete(scheduleId)) {
              deferralsChanged = true;
            }
          }
          for (const scheduleId of this.persistentPrecheck.keys()) {
            if (!activeIds.has(scheduleId) && !this.hasInflightAttemptForSchedule(scheduleId)) {
              this.persistentPrecheck.delete(scheduleId);
            }
          }
          if (deferralsChanged) this.emitRuntimeState();
          for (const sch of actives) {
            const pendingWrite = this.pendingExpireWrites.get(sch.id);
            if (pendingWrite && pendingWrite.version <= sch.updatedAt) {
              if (this.mayIssueStorageRequest(expireWriteKey(sch.id))) {
                this.pendingExpireWrites.delete(sch.id);
              } else {
                this.logExpireWriteBackoff(sch.id, this.outstandingRequestCount(expireWriteKey(sch.id)));
              }
            }
            const previous = previousSchedules.get(sch.id);
            const cadenceChanged =
              !previous ||
              previous.cronExpr !== sch.cronExpr ||
              previous.timezone !== sch.timezone ||
              previous.intervalMs !== sch.intervalMs ||
              previous.manual !== sch.manual;
            if (this.residentTeardownFences.has(sch.id)) continue;
            const current = this.keepInvalidScheduleQuarantined(sch, now, cadenceChanged);
            this.activeSchedules.set(current.id, current);
          }
        } else {
          this.listActiveFailed = true;
        }
        const currentById = new Map((actives ?? []).map((sch) => [sch.id, sch]));
        let dispatchReadTimeout: StorageAwaitTimeoutError | undefined;
        for (const [runId, previous] of dispatchSnapshots) {
          let current: Schedule | null | undefined = currentById.get(previous.id);
          if (!current) {
            const readPromise = this.getGuardFallbackRead(previous.id);
            const remaining = preGateRemaining(preGateDeadline);
            if (remaining <= 0) {
              this.armGuardLateApply(runId, previous, readPromise);
              dispatchReadTimeout ??= new StorageAwaitTimeoutError('dispatchSnapshotGet');
              continue;
            }
            try {
              current = await withStorageTimeout(
                readPromise,
                Math.max(1, remaining),
                'dispatchSnapshotGet',
              );
            } catch (err) {
              if (err instanceof StorageAwaitTimeoutError) {
                dispatchReadTimeout = err;
                this.armGuardLateApply(runId, previous, readPromise);
                if (this.tickHandle !== tickHandle) return;
                continue;
              }
              throw err;
            }
          }
          if (this.tickHandle !== tickHandle) return;
          if (current && this.automaticDispatchSchedules.get(runId) === previous) {
            if (this.isSupersededSnapshot(current)) continue;
            this.automaticDispatchSchedules.set(runId, current);
          }
        }
        if (listActiveTimeout) throw listActiveTimeout;
        if (dispatchReadTimeout) throw dispatchReadTimeout;
      } catch (err) {
        if (err instanceof StorageAwaitTimeoutError) this.logPreGateTimeout(err.phase);
        else this.logger?.warn?.('scheduler: active-schedule DB sync failed', err);
      }
      if (this.tickHandle !== tickHandle) return;
      await this.runPreGatePhase('sweep', preGateDeadline, () => this.runSweepSingleFlight(now));
    }
    if (this.tickHandle !== tickHandle) return;
    await this.runPreGatePhase('retryPendingReplans', preGateDeadline, () => this.retryPendingReplans(now));
    if (this.tickHandle !== tickHandle) return;
    this.maybePruneExpiredSchedules(now);
    this.maybePruneOldSkippedRuns(now);
    const due: Schedule[] = [];
    for (const sch of this.activeSchedules.values()) {
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      if (this.residentTeardownFences.has(sch.id) || this.pendingProcessReleases.has(sch.id) ||
          this.pendingResidentReleases.has(sch.id)) continue;
      if (await this.expireSchedule(sch, this.clock.now(), preGateDeadline)) continue;
      if (this.tickHandle !== tickHandle) return;
      if (this.residentTeardownFences.has(sch.id) || !this.activeSchedules.has(sch.id)) continue;
      if (sch.nextFireAt !== undefined && sch.nextFireAt <= now && !this.inflightByschedule.has(sch.id)) {
        due.push(sch);
      }
    }
    if (due.length === 0) {
      this.syncWaitingSchedules([]);
      this.resetGateLogState();
      return;
    }
    due.sort((a, b) => (a.nextFireAt ?? 0) - (b.nextFireAt ?? 0));
    let remainingExecSlots = this.availableAdmissionSlots(false);
    let remainingPrecheckSlots = this.availableAdmissionSlots(true);
    const toFire: { schedule: Schedule; sleepCatchUpPlannedAt?: number }[] = [];
    const gatedSchedules: Schedule[] = [];
    const pendingScheduleIds = new Set([...this.inflightAttempts.values()].map((attempt) => attempt.scheduleId));
    for (const sch of due) {
      if (pendingScheduleIds.has(sch.id)) continue;
      const precheck = this.usesPrecheckPool(sch);
      if ((precheck ? remainingPrecheckSlots : remainingExecSlots) <= 0) {
        gatedSchedules.push(sch);
        continue;
      }
      const plannedFireAt = sch.nextFireAt!;
      const tick = this.canTick?.({ scheduleId: sch.id, plannedFireAt, lateMs: Math.max(0, this.clock.now() - plannedFireAt) });
      if (tick === false) continue;
      if (precheck) remainingPrecheckSlots -= 1;
      else remainingExecSlots -= 1;
      toFire.push({ schedule: sch, ...(tick === 'sleep-catch-up' ? { sleepCatchUpPlannedAt: plannedFireAt } : {}) });
    }
    const gated = gatedSchedules.length;
    for (const { schedule } of toFire) {
      this.activeSchedules.delete(schedule.id);
    }
    const firePromises = toFire.map(({ schedule, sleepCatchUpPlannedAt }) => this.fireOne(schedule, tickHandle, sleepCatchUpPlannedAt));
    this.syncWaitingSchedules(gatedSchedules);
    if (gated > 0) {
      this.logConcurrencyGateHolding(gatedSchedules);
    } else {
      this.resetGateLogState();
    }
    if (firePromises.length === 0) return;
    await Promise.all(firePromises);
  }

  private logWebhookDeferredFailure(
    scheduleId: string,
    runId: string,
    stage: WebhookDeferredFailureStage,
    message: string,
    error: unknown,
  ): void {
    try {
      const summary = formatSafeErrorSummary(error);
      const key = JSON.stringify([scheduleId, stage, summary]);
      const now = this.clock.now();
      const entry = this.webhookDeferredFailureLogs.get(key);
      if (entry) {
        if (now >= entry.lastLogAt && now - entry.lastLogAt < GATE_LOG_HEARTBEAT_MS) {
          entry.suppressed += 1;
          return;
        }
        const suppressedCount = entry.suppressed;
        this.logger?.warn?.(message, {
          scheduleId,
          runId,
          stage,
          error: summary,
          ...(suppressedCount > 0 ? { suppressedCount } : {}),
        });
        entry.lastLogAt = now;
        entry.suppressed = 0;
        return;
      }
      this.logger?.warn?.(message, { scheduleId, runId, stage, error: summary });
      if (this.webhookDeferredFailureLogs.size >= MAX_WEBHOOK_DEFERRED_FAILURE_LOG_KEYS) {
        const oldestKey = this.webhookDeferredFailureLogs.keys().next().value;
        if (oldestKey !== undefined) this.webhookDeferredFailureLogs.delete(oldestKey);
      }
      this.webhookDeferredFailureLogs.set(key, { scheduleId, stage, lastLogAt: now, suppressed: 0 });
    } catch {
      return;
    }
  }

  private clearWebhookDeferredFailureLogs(scheduleId: string, stage?: WebhookDeferredFailureStage): void {
    try {
      for (const [key, entry] of this.webhookDeferredFailureLogs) {
        if (entry.scheduleId === scheduleId && (stage === undefined || entry.stage === stage)) {
          this.webhookDeferredFailureLogs.delete(key);
        }
      }
    } catch {
      return;
    }
  }

  private resetGateLogState(options?: { resetThrottle?: boolean }): void {
    this.lastGateLogSignature = null;
    this.gateLogSuppressedCount = 0;
    this.lastGateLogSuppressedAt = null;
    if (options?.resetThrottle) {
      this.lastGateLogAt = null;
    }
  }

  private buildGateLogSignature(gatedSchedules: readonly Schedule[]): string {
    const inFlight = [...this.inflightAttempts.values()]
      .map((attempt) => [attempt.runId, attempt.phase] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const gated = gatedSchedules.map((schedule) => schedule.id).sort();
    return JSON.stringify([inFlight, gated]);
  }

  private logConcurrencyGateHolding(gatedSchedules: readonly Schedule[]): void {
    if (!this.logger?.info) return;
    const now = this.clock.now();
    const clockSteppedBack = this.lastGateLogAt !== null && now < this.lastGateLogAt;
    const elapsedMs =
      this.lastGateLogAt === null || clockSteppedBack
        ? Number.POSITIVE_INFINITY
        : now - this.lastGateLogAt;
    if (elapsedMs < GATE_LOG_THROTTLE_MS) return;

    const signature = this.buildGateLogSignature(gatedSchedules);
    const unchanged = !clockSteppedBack && this.lastGateLogSignature === signature;
    if (unchanged && elapsedMs < GATE_LOG_HEARTBEAT_MS) {
      if (this.lastGateLogSuppressedAt !== null && now < this.lastGateLogSuppressedAt) {
        this.lastGateLogSuppressedAt = now;
      } else if (
        this.lastGateLogSuppressedAt === null ||
        now - this.lastGateLogSuppressedAt >= GATE_LOG_THROTTLE_MS
      ) {
        this.gateLogSuppressedCount += 1;
        this.lastGateLogSuppressedAt = now;
      }
      return;
    }

    const suppressedCount = this.gateLogSuppressedCount;
    this.lastGateLogAt = now;
    this.lastGateLogSignature = signature;
    this.gateLogSuppressedCount = 0;
    this.lastGateLogSuppressedAt = now;
    this.logger.info('scheduler: concurrency gate holding due fires', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      inFlight: this.inflightAttempts.size,
      slotsInUse: this.countSlotsInUse(),
      maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      prechecksInUse: this.countPrechecksInUse(),
      maxConcurrentPrechecks: this.maxConcurrentPrechecks,
      inFlightRuns: this.describeInflightRuns(now),
      gatedSchedules: gatedSchedules.map((schedule) => ({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        waitingMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
      })),
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
    });
  }

  private async runPreGatePhase(
    phase: string,
    deadline: number,
    work: () => Promise<void>,
  ): Promise<void> {
    const remaining = preGateRemaining(deadline);
    if (remaining <= 0) {
      this.logPreGateTimeout(phase);
      return;
    }
    try {
      await withStorageTimeout(work(), remaining, phase);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        this.logPreGateTimeout(phase);
        return;
      }
      throw err;
    }
  }

  private logPreGateTimeout(phase: string): void {
    const now = this.clock.now();
    if (now - this.lastPreGateTimeoutLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastPreGateTimeoutLogAt = now;
    this.logger?.warn?.(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        phase,
        timeoutMs: this.preGateStorageTimeoutMs,
      },
    );
  }

  private logExpireWriteBackoff(scheduleId: string, outstanding: number): void {
    const now = this.clock.now();
    if (now - this.lastExpireWriteBackoffLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastExpireWriteBackoffLogAt = now;
    this.logger?.warn?.(
      'scheduler: expiry write retry capped — the write channel looks wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        outstanding,
        cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      },
    );
  }

  private async expireSchedule(
    schedule: Schedule,
    now: number,
    preGateDeadline?: number,
    storage: ScheduleRowStorage = this.storage,
  ): Promise<boolean> {
    if (!hasExpired(schedule, now)) return false;
    const pendingWrite = this.pendingExpireWrites.get(schedule.id);
    if (pendingWrite && pendingWrite.version >= schedule.updatedAt) return true;
    if (preGateDeadline !== undefined && preGateRemaining(preGateDeadline) <= 0) {
      this.logPreGateTimeout('expireSchedule');
      return true;
    }
    const budget = Math.max(1, preGateRemaining(
      preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
    ));
    if (!this.mayIssueStorageRequest(expireWriteKey(schedule.id))) return true;
    let updatePromise: Promise<Schedule | null> | undefined;
    let fallbackRead: Promise<Schedule | null> | undefined;
    const generation = this.lifecycleGeneration;
    try {
      updatePromise = storage.update(schedule.id, {
        status: 'expired', nextFireAt: undefined,
      }, schedule);
      this.trackPendingExpireWrite(schedule.id, schedule.updatedAt, updatePromise);
      const updated = await withStorageTimeout(updatePromise, budget, 'expireSchedule');
      if (generation !== this.lifecycleGeneration) return true;
      let current: Schedule | null;
      if (updated) {
        current = updated;
      } else {
        fallbackRead = this.getExpiryFallbackRead(schedule.id, storage);
        current = await withStorageTimeout(
          fallbackRead,
          Math.max(1, preGateRemaining(
            preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
          )),
          'expireSchedule',
        );
        if (generation !== this.lifecycleGeneration) return true;
      }
      if (current) {
        if (this.isSupersededSnapshot(current)) return true;
        this.refreshAutomaticDispatchSchedules(current);
        if (current.status === 'active') this.activeSchedules.set(current.id, current);
        else {
          this.activeSchedules.delete(schedule.id);
          this.retireResident(current);
          this.retireProcesses(current);
          if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
        }
      } else {
        this.activeSchedules.delete(schedule.id);
        if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
      }
      if (updated) this.emitScheduleChanged(schedule.id, updated);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        this.logPreGateTimeout(err.phase);
        if (updatePromise) this.armExpireLateApply(schedule.id, updatePromise, generation, storage, fallbackRead);
        return true;
      }
      this.activeSchedules.set(schedule.id, schedule);
      this.logger?.warn?.('scheduler: could not persist deadline expiry', { scheduleId: schedule.id, error: String(err) });
    }
    return true;
  }

  private armExpireLateApply(
    scheduleId: string,
    update: Promise<Schedule | null>,
    generation: number,
    storage: ScheduleRowStorage,
    fallbackRead?: Promise<Schedule | null>,
  ): void {
    void update.then(
      (late) => {
        if (generation !== this.lifecycleGeneration) return;
        if (late) {
          if (this.isStaleExpireResult(late)) return;
          this.refreshAutomaticDispatchSchedules(late);
          if (late.status === 'active') this.activeSchedules.set(late.id, late);
          else {
            this.activeSchedules.delete(late.id);
            this.retireResident(late);
            this.retireProcesses(late);
            if (this.consecutiveDeferrals.delete(late.id)) this.emitRuntimeState();
          }
          this.emitScheduleChanged(late.id, late);
          return;
        }
        const read = fallbackRead ?? this.getExpiryFallbackRead(scheduleId, storage);
        void read.then(
          (current) => {
            if (generation !== this.lifecycleGeneration) return;
            if (!current) return;
            if (this.isSupersededSnapshot(current)) return;
            this.refreshAutomaticDispatchSchedules(current);
            if (current.status === 'active') this.activeSchedules.set(current.id, current);
            else {
              this.activeSchedules.delete(current.id);
              this.retireResident(current);
              this.retireProcesses(current);
              if (this.consecutiveDeferrals.delete(current.id)) this.emitRuntimeState();
            }
          },
          () => undefined,
        );
      },
      () => undefined,
    );
  }

  private getExpiryFallbackRead(scheduleId: string, storage: ScheduleRowStorage): Promise<Schedule | null> {
    const existing = this.pendingExpireReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    if (
      existing &&
      !this.mayIssueStorageRequest(expiryReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = storage.get(scheduleId);
    this.pendingExpireReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(expiryReadKey(scheduleId), read);
    const clear = () => {
      const current = this.pendingExpireReads.get(scheduleId);
      if (current?.read === read) this.pendingExpireReads.delete(scheduleId);
    };
    void read.then(clear, clear);
    return read;
  }

  private getGuardFallbackRead(scheduleId: string): Promise<Schedule | null> {
    const existing = this.inFlightGuardReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    if (
      existing &&
      !this.mayIssueStorageRequest(guardReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = this.storage.get(scheduleId);
    this.guardReadIssueTokens.set(scheduleId, {});
    this.inFlightGuardReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(guardReadKey(scheduleId), read);
    const clear = () => {
      const current = this.inFlightGuardReads.get(scheduleId);
      if (current?.read === read) this.inFlightGuardReads.delete(scheduleId);
    };
    void read.then(clear, clear);
    return read;
  }

  private armGuardLateApply(runId: string, previous: Schedule, read: Promise<Schedule | null>): void {
    const token = this.guardReadIssueTokens.get(previous.id);
    void read.then(
      (value) => {
        if (!value) return;
        if (this.guardReadIssueTokens.get(previous.id) !== token) return;
        if (this.automaticDispatchSchedules.get(runId) !== previous) return;
        if (this.isSupersededSnapshot(value)) return;
        this.automaticDispatchSchedules.set(runId, value);
      },
      () => undefined,
    );
  }

  private isStaleExpireResult(late: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(late.id);
    if (!cached) return false;
    if (cached.updatedAt > late.updatedAt) return true;
    return cached.expireAt !== late.expireAt;
  }

  private currentScheduleSnapshot(scheduleId: string): Schedule | undefined {
    const cached = this.activeSchedules.get(scheduleId);
    let newest = cached;
    for (const snapshot of this.automaticDispatchSchedules.values()) {
      if (snapshot.id !== scheduleId) continue;
      if (!newest || snapshot.updatedAt > newest.updatedAt) newest = snapshot;
    }
    return newest;
  }

  private isSupersededSnapshot(current: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(current.id);
    return Boolean(cached && current.updatedAt < cached.updatedAt);
  }

  private outstandingRequestCount(key: string): number {
    return this.outstandingRequests.get(key)?.size ?? 0;
  }

  private trackOutstandingRequest(key: string, request: Promise<unknown>): boolean {
    if (this.outstandingRequestCount(key) >= MAX_OUTSTANDING_STORAGE_REQUESTS) return false;
    const token = { issuedAt: this.clock.now() };
    const live = this.outstandingRequests.get(key) ?? new Set<{ issuedAt: number }>();
    live.add(token);
    this.outstandingRequests.set(key, live);
    const clear = () => {
      const current = this.outstandingRequests.get(key);
      if (current?.has(token)) {
        current.delete(token);
        if (current.size === 0) this.outstandingRequests.delete(key);
      } else {
        const orphans = this.outstandingOrphans.get(key);
        if (!orphans?.has(token)) return;
        orphans.delete(token);
        if (orphans.size === 0) this.outstandingOrphans.delete(key);
      }
      this.lastStorageResponseAt = this.clock.now();
      this.outstandingProbes.delete(key);
    };
    void request.then(clear, clear);
    return true;
  }

  private mayIssueStorageRequest(key: string): boolean {
    const live = this.outstandingRequests.get(key);
    if ((live?.size ?? 0) < MAX_OUTSTANDING_STORAGE_REQUESTS) return true;
    const oldest = live?.values().next().value;
    if (!oldest) return true;
    const now = this.clock.now();
    if (now - oldest.issuedAt < OUTSTANDING_REQUEST_ORPHAN_MS) return false;
    const probe = this.outstandingProbes.get(key);
    if (probe && now < probe.nextProbeAt) return false;
    if ((this.outstandingOrphans.get(key)?.size ?? 0) >= MAX_OUTSTANDING_PROBES) return false;
    if (this.lastStorageResponseAt === 0 || now - this.lastStorageResponseAt > OUTSTANDING_PROBE_MAX_MS) {
      return false;
    }
    const backoffMs = probe?.backoffMs ?? OUTSTANDING_PROBE_BASE_MS;
    this.outstandingProbes.set(key, {
      nextProbeAt: now + backoffMs,
      backoffMs: Math.min(backoffMs * 2, OUTSTANDING_PROBE_MAX_MS),
    });
    live.delete(oldest);
    if (live.size === 0) this.outstandingRequests.delete(key);
    const orphans = this.outstandingOrphans.get(key) ?? new Set<{ issuedAt: number }>();
    orphans.add(oldest);
    this.outstandingOrphans.set(key, orphans);
    this.logger?.warn?.('scheduler: capped storage path probed for recovery', {
      key,
      oldestAgeMs: now - oldest.issuedAt,
      cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      orphans: orphans.size,
    });
    return true;
  }

  private trackPendingExpireWrite(
    scheduleId: string,
    version: number,
    update: Promise<Schedule | null>,
  ): void {
    this.pendingExpireWrites.set(scheduleId, { version, update });
    this.trackOutstandingRequest(expireWriteKey(scheduleId), update);
    const clear = () => {
      const tracked = this.pendingExpireWrites.get(scheduleId);
      if (tracked && tracked.update === update) this.pendingExpireWrites.delete(scheduleId);
    };
    void update.then(clear, clear);
  }

  private refreshAutomaticDispatchSchedules(schedule: Schedule): void {
    for (const [runId, previous] of this.automaticDispatchSchedules) {
      if (previous.id === schedule.id) this.automaticDispatchSchedules.set(runId, schedule);
    }
  }

  private async fireOne(schedule: Schedule, tickHandle: ReturnType<typeof setInterval> | null, sleepCatchUpPlannedAt?: number): Promise<void> {
    if (this.tickHandle !== tickHandle) return;
    const runId = this.generateId();
    const now = this.clock.now();
    this.beginInflightAttempt({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId,
      source: 'automatic',
      executionMode: schedule.executionMode ?? 'agent',
      slotWaitMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
      phase: 'claiming',
      scheduleAttributed: true,
      ...(schedule.targetSessionId ? { targetSessionId: schedule.targetSessionId } : {}),
      ...(schedule.workingDir ? { workingDir: schedule.workingDir } : {}),
      ...(this.usesPrecheckPool(schedule) ? { precheckOnly: true } : {}),
    });
    this.automaticDispatchSchedules.set(runId, schedule);
    const settlement = Promise.withResolvers<void>();
    this.attemptSettlements.set(runId, settlement.promise);
    try {
      await this.fireOneInner(schedule, runId, this.captureFireContext?.(), sleepCatchUpPlannedAt);
    } finally {
      this.automaticDispatchSchedules.delete(runId);
      this.finishInflightAttempt(runId);
      this.attemptSettlements.delete(runId);
      settlement.resolve();
    }
  }

  private async fireOneInner(schedule: Schedule, runId: string, assertFireContext?: () => void, wakeCatchUpPlannedAt?: number): Promise<void> {
    const plannedFireAt = schedule.nextFireAt;
    const scheduledIntervalMs = schedule.intervalMs;
    if (schedule.nextFireAt !== undefined) {
      let claimed: Schedule | null;
      try {
        const expectedUpdatedAt = this.canManageAutomaticSchedule ? schedule.updatedAt : undefined;
        claimed = await this.storage.claimDueFire(schedule.id, schedule.nextFireAt, expectedUpdatedAt);
      } catch (err) {
        this.logger?.warn?.('scheduler: claimDueFire errored, retry next tick', {
          scheduleId: schedule.id,
          error: String(err),
        });
        this.activeSchedules.set(schedule.id, schedule);
        return;
      }
      if (!claimed) {
        const fresh = await this.storage.get(schedule.id);
        if (fresh && fresh.status === 'active') this.activeSchedules.set(fresh.id, fresh);
        else this.activeSchedules.delete(schedule.id);
        this.logger?.info?.('scheduler: due fire already claimed elsewhere, skipped', {
          scheduleId: schedule.id,
        });
        return;
      }
      if (this.automaticDispatchSchedules.get(runId) === schedule) {
        this.automaticDispatchSchedules.set(runId, claimed);
      }
      schedule = claimed;
      if (await this.expireSchedule(schedule, this.clock.now())) return;
      try {
        computeNextFireAt(schedule, this.clock.now());
        this.invalidScheduleIds.delete(schedule.id);
      } catch (err) {
        this.invalidScheduleIds.add(schedule.id);
        this.logger?.warn?.('scheduler: quarantined invalid schedule after due-fire claim', {
          scheduleId: schedule.id,
          error: String(err),
        });
        return;
      }
    }
    this.updateInflightAttempt(runId, 'persisting', schedule);
    if (!this.inflightAttempts.has(runId) || this.claimTeardownAbortedRunIds.has(runId)) {
      this.logger?.info?.('scheduler: attempt released before run persisted; dropping fire', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      return;
    }
    const firedAt = this.clock.now();
    const sleepCatchUpPlannedAt =
      wakeCatchUpPlannedAt !== undefined && wakeCatchUpPlannedAt < firedAt ? wakeCatchUpPlannedAt : undefined;
    const triggerSource = schedule.prTrigger || schedulePrTriggers(schedule).length > 0 ? 'pr-check' : undefined;
    try {
      const run = initialDispatchRun(schedule, runId, firedAt, triggerSource);
      if (sleepCatchUpPlannedAt !== undefined) {
        run.resultText = appendScheduleSleepCatchUpNote(undefined, sleepCatchUpPlannedAt);
      }
      await this.storage.insertRun(run);
    } catch (err) {
      this.logger?.error?.('insertRun failed', err);
      return;
    }
    if (this.residentTeardownFences.has(schedule.id)) {
      try {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'schedule torn down before dispatch',
        });
      } catch (err) {
        this.logger?.warn?.('scheduler: failed to mark pre-dispatch run aborted', {
          runId, error: String(err),
        });
      }
      this.logger?.info?.('scheduler: due fire dropped, schedule torn down during claim->persist', {
        scheduleId: schedule.id,
        runId,
      });
      this.finishInflightAttempt(runId);
      return;
    }
    await this.executePreparedDispatch(schedule, runId, firedAt, { kind: 'timed', plannedFireAt, scheduledIntervalMs, sleepCatchUpPlannedAt }, assertFireContext);
  }

  private async executePreparedDispatch(schedule: Schedule, runId: string, firedAt: number, dispatch: PreparedDispatch, assertFireContext?: () => void, onDetached?: () => void): Promise<DispatchResult> {
    const timed = dispatch.kind === 'timed';
    const options = timed ? undefined : dispatch.options;
    const recovery = timed ? undefined : dispatch.recovery;
    const claimTeardownAborted = timed
      ? this.claimTeardownAbortedRunIds.delete(runId)
      : this.claimTeardownAbortedRunIds.has(runId);
    if (!this.inflightAttempts.has(runId) || claimTeardownAborted) {
      await this.finishAbortedBeforeDispatch(
        schedule, runId,
        claimTeardownAborted ? 'schedule teardown in progress' : 'scheduler stopped before dispatch',
        recovery?.sessionId ?? undefined,
      );
      if (!timed && claimTeardownAborted) return { runId };
      this.logger?.info?.(`scheduler: attempt released during pre-register await (stopped); dropping ${timed ? 'fire' : 'runNow'}`, {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      if (!timed) throw new Error(`scheduler stopped while starting runNow (scheduleId=${schedule.id})`);
      return { runId };
    }
    if (!timed && !recovery && schedule.lifecycle === 'resident') {
      const fenceHeld = this.residentTeardownFences.has(schedule.id);
      const leftRegistry = dispatch.dispatchableAtEntry && !this.isScheduleDispatchableInMemory(schedule.id);
      const deletedMidWindow = dispatch.deletedMidWindow;
      if (fenceHeld || leftRegistry || deletedMidWindow) {
        await this.finishAbortedBeforeDispatch(
          schedule, runId,
          fenceHeld ? 'schedule torn down before dispatch'
            : deletedMidWindow ? 'schedule deleted before dispatch' : 'schedule no longer active before dispatch',
        );
        this.logger?.info?.('scheduler: manual run dropped, schedule torn down before dispatch', {
          scheduleId: schedule.id,
          runId,
          fenceHeld,
          deletedMidWindow,
        });
        return { runId };
      }
    }
    const controller = new AbortController();
    this.registerInflight(schedule.id, runId, controller);
    if (schedule.silentWhenIdle) {
      this.silencedRuns.add(runId);
    }
    this.emitEvent({
      type: 'fired',
      scheduleId: schedule.id,
      runId,
      ...(!timed && dispatch.persistedLastFiredAt !== undefined ? { lastFiredAt: dispatch.persistedLastFiredAt } : {}),
      ...(schedule.silentWhenIdle ? { silent: true } : {}),
    });

    if (!timed && options?.returnOnAccept && !recovery) {
      let background: Promise<DispatchResult>;
      try {
        background = this.runInBackground(() =>
          this.runAcceptedDispatch(schedule, runId, firedAt, dispatch, controller, assertFireContext),
        );
      } catch (err) {
        this.unregisterInflight(schedule.id, runId);
        this.silencedRuns.delete(runId);
        this.quietFailedRuns.delete(runId);
        throw err;
      }
      onDetached?.();
      void background
        .catch((err) => {
          this.logger?.warn?.('schedule detached runNow failed', {
            scheduleId: schedule.id,
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          this.finishInflightAttempt(runId);
        });
      return { runId };
    }

    return this.runAcceptedDispatch(schedule, runId, firedAt, dispatch, controller, assertFireContext);
  }

  private async runAcceptedDispatch(schedule: Schedule, runId: string, firedAt: number, dispatch: PreparedDispatch, controller: AbortController, assertFireContext?: () => void): Promise<DispatchResult> {
    const timed = dispatch.kind === 'timed';
    const options = timed ? undefined : dispatch.options;
    const recovery = timed ? undefined : dispatch.recovery;

    let sessionId: string | undefined;
    let resultText: string | undefined;
    let runError: string | undefined;
    let queueInterrupted = false;
    let deferred = false;
    let deferRetryMs: number | undefined;
    let deferReason: string | undefined;
    let skipped = false;
    let residentQuiet = false;
    let nextCheckAt: number | undefined;
    let preRunCheckSucceeded = false;
    let permissionBlocked: { count: number; tools: string[] } | undefined;
    let knownSessionId: string | undefined;
    let persistentBackoffMs: number | undefined;
    let lastNonHostPersistedHookResult: PreRunHookRunResult | undefined;
    let dispatchFailureSettlement: 'quiet' | 'restore-notice' | undefined;
    const expectedScheduleRevision = timed ? schedule.scheduleRevision : dispatch.expectedScheduleRevision;
    const expectedUpdatedAt = timed ? schedule.updatedAt : dispatch.expectedUpdatedAt;
    const quietConfig = (timed || (!recovery && !options?.webhook && options?.deferToCaller
      && options.trigger?.source === 'pr-status'))
      && schedule.targetSessionId && schedule.preRunHook?.command?.trim()
      ? recheckQuietConfig(schedule) : undefined;
    const quietRevision = timed || schedule.scheduleRevision === undefined
      ? schedule.scheduleRevision : schedule.scheduleRevision + 1;
    const persistentResetGenAtStart = timed
      ? this.currentPersistentPrecheckGeneration(schedule.id) : dispatch.persistentResetGenAtStart;
    const enterPrecheck = !recovery && this.usesPrecheckPool(schedule);
    if (enterPrecheck) {
      const attempt = this.inflightAttempts.get(runId);
      if (timed && attempt && !attempt.precheckOnly) {
        if (!this.hasFreePrecheckSlot()) {
          deferred = true;
          deferRetryMs = 15_000;
          deferReason = 'concurrency-gate';
        }
        attempt.precheckOnly = true;
      }
      this.updateInflightAttempt(runId, 'precheck');
    } else {
      const attempt = this.inflightAttempts.get(runId);
      if (attempt?.precheckOnly) {
        if (!this.tryPromotePrecheckToRunning(runId)) {
          deferred = true;
          deferRetryMs = 15_000;
          deferReason = 'concurrency-gate';
        }
      } else {
        this.updateInflightAttempt(runId, 'running');
      }
    }
    const assertAgentContext = schedule.executionMode === 'script' ? undefined : assertFireContext;
    try {
      if (!deferred) {
        assertAgentContext?.();
        if (timed && schedule.lifecycle === 'resident') await this.prepareResidentFire(schedule, controller.signal);
        const targetSessionId = recovery?.sessionId ?? schedule.targetSessionId;
        if (targetSessionId) {
          await this.validateTargetSession?.(targetSessionId, 'fire', schedule);
        }
        assertAgentContext?.();
        if (this.isRunFenced({ targetSessionId, workingDir: schedule.workingDir, expectedPreRunWorkingDir: options?.expectedSchedule?.effectiveWorkingDir })) {
          deferred = true;
          deferRetryMs = 5_000;
          deferReason = WORKTREE_HIBERNATING_DEFER_REASON;
        }
      }
      if (!deferred) {
        if (!timed && schedule.lifecycle === 'resident') await this.prepareResidentFire(schedule, controller.signal);
        const result = await (timed ? this.runner : dispatch.runner).fire(schedule, {
          ...(timed ? { timed: true } : {
            deferToCaller: options?.deferToCaller,
            webhook: options?.webhook,
            resumeSessionId: recovery?.sessionId,
            ...(options?.trigger ? { trigger: options.trigger } : {}),
            ...(options?.expectedSchedule?.effectiveWorkingDir
              ? { expectedPreRunWorkingDir: options.expectedSchedule.effectiveWorkingDir } : {}),
          }),
          runId,
          firedAt,
          ...(timed && dispatch.sleepCatchUpPlannedAt !== undefined
            ? { sleepCatchUpPlannedAt: dispatch.sleepCatchUpPlannedAt } : {}),
          assertFireContext: assertAgentContext,
          signal: controller.signal,
          canDispatch: timed
            ? () => !hasExpired(this.automaticDispatchSchedules.get(runId) ?? schedule, this.clock.now())
            : options?.canDispatch,
          onSessionBound: this.buildOnSessionBound(schedule.id, runId),
          onPreRunHookCompleted: this.buildOnPreRunHookCompleted(
            schedule.id,
            runId,
            firedAt,
            timed ? 'automatic' : 'run-now',
            persistentResetGenAtStart,
            (hook, meta) => {
              preRunCheckSucceeded = hook.checkSucceeded === true;
              if (hook.nextCheckAt !== undefined) nextCheckAt = hook.nextCheckAt;
              if (hook.automationHost?.hostOnly !== true) {
                lastNonHostPersistedHookResult = meta.persistedResult;
                if (timed && meta.persistentBackoffMs !== undefined) {
                  persistentBackoffMs = meta.persistentBackoffMs;
                }
              }
            },
          ),
          acquireExecutionSlot: this.buildAcquireExecutionSlot(runId),
          onTurnActive: timed ? this.buildOnTurnActive(runId) : (sessionId) => {
            dispatch.onTurnAccepted();
            this.buildOnTurnActive(runId)(sessionId);
          },
          createChildRun: this.buildCreateChildRun(schedule.id, firedAt),
          onQueueWaitStart: this.buildOnQueueWaitStart(runId),
          endQueueWait: this.buildEndQueueWait(runId),
          tryQuietRecheckDispatchFailure: quietConfig !== undefined
            ? async (targetId, error) => {
              dispatchFailureSettlement = await this.tryQuietRecheckDispatchFailure(
                schedule, runId, firedAt, targetId, error, lastNonHostPersistedHookResult,
                (current, now, interval) => {
                  if (nextCheckAt !== undefined || persistentBackoffMs !== undefined) return undefined;
                  if (timed) {
                    if (dispatch.plannedFireAt === undefined) return undefined;
                    return nextAutomaticIntervalFire(current, firedAt, now, interval, dispatch.plannedFireAt, dispatch.scheduledIntervalMs);
                  }
                  return current.nextFireAt !== undefined && sameSingleWatchedPr(current, options?.trigger)
                    ? now + interval
                    : current.nextFireAt;
                },
                controller.signal, quietRevision, quietConfig, assertAgentContext,
              );
              if (dispatchFailureSettlement === 'quiet') this.quietFailedRuns.add(runId);
              if (dispatchFailureSettlement === 'restore-notice') {
                try {
                  await this.persistFailedRun(runId, { readAt: undefined, preRunHookResult: lastNonHostPersistedHookResult });
                  dispatchFailureSettlement = undefined;
                } catch (storageError) {
                  this.logger?.warn?.('scheduler: could not restore recheck dispatch failure notification', {
                    runId, error: String(storageError),
                  });
                }
              }
              return dispatchFailureSettlement === 'quiet';
            } : undefined,
          onRunnerNotified: this.buildOnRunnerNotified(runId),
          onProgress: this.buildOnProgress(runId),
        });
        sessionId = result.sessionId;
        resultText = result.resultText;
        residentQuiet = result.quiet === true;
        deferred = result.deferred ?? false;
        deferRetryMs = result.deferRetryMs;
        deferReason = result.deferReason;
        skipped = result.skipped ?? false;
        permissionBlocked = result.permissionBlocked;
        if (permissionBlocked) this.unsilencePermissionBlockedRun(runId);
        if (result.preRunCheckSucceeded) preRunCheckSucceeded = true;
        if (result.nextCheckAt !== undefined) nextCheckAt = result.nextCheckAt;
      }
    } catch (err) {
      if (!timed && recovery && !dispatch.isTurnAccepted() && !this.abandonedRuns.has(runId)) throw err;
      runError = err instanceof Error ? err.message : String(err);
      queueInterrupted = err instanceof ScheduleQueueInterruptedError;
      if (timed) this.logger?.warn?.('schedule fire failed', { scheduleId: schedule.id, runId, error: omitScheduleRemoteSource(runError) });
    } finally {
      knownSessionId = this.resolveTerminalSessionId(runId, sessionId, schedule.targetSessionId);
      this.unregisterInflight(schedule.id, runId);
      this.updateInflightAttempt(runId, 'finalizing');
    }

    if (this.consumeAbandonedRun(runId)) {
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      return { runId };
    }

    const wasAborted = queueInterrupted || this.wasRunAborted(schedule, controller.signal, runError);
    if (!timed) dispatch.onSettled(wasAborted);
    const stallAborted = this.wasStallAborted(runId);

    const finishedAt = this.clock.now();

    if (deferred && !wasAborted) {
      if (recovery) {
        this.consecutiveDeferrals.delete(schedule.id);
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt, errorMsg: 'app restarted',
        });
        this.silencedRuns.delete(runId);
        this.quietFailedRuns.delete(runId);
        this.emitEvent({ type: 'changed', scheduleId: schedule.id });
        return { runId, deferred: true };
      }
      try {
        await this.storage.deleteRun(runId);
        this.clearWebhookDeferredFailureLogs(schedule.id, 'delete-run');
      } catch (err) {
        this.logger?.warn?.('deleteRun on defer failed', { scheduleId: schedule.id, runId, error: String(err) });
      }
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      const keepTiming = !timed && (options?.deferToCaller || deferReason === TASK_MOVING_DEFER_REASON);
      const deferral = keepTiming
        ? null
        : this.recordDeferral(schedule.id, runId, finishedAt, deferRetryMs ?? 60_000, deferReason);
      const retryAt = finishedAt + (deferral?.retryMs ?? (deferRetryMs ?? 60_000));
      let updated: Schedule | null | undefined;
      try {
        updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
          const userRescheduled = current.status === 'active'
            && !hasExpired(current, finishedAt)
            && !sameFireTiming(current, schedule)
            && current.nextFireAt !== undefined;
          return {
            ...(!keepTiming && !userRescheduled && (!timed || deferReason !== TASK_MOVING_DEFER_REASON || (dispatch.plannedFireAt !== undefined &&
              current.status === 'active' && current.nextFireAt === undefined && current.manual === schedule.manual))
              ? { nextFireAt: beforeDeadline(current, retryAt) } : {}),
            ...(current.status === 'active' && hasExpired(current, finishedAt) ? { status: 'expired' as const } : {}),
            ...(!timed && current.lastFiredAt === firedAt ? { lastFiredAt: schedule.lastFiredAt } : {}),
          };
        });
      } catch (error) {
        if (!options?.webhook) throw error;
        this.logWebhookDeferredFailure(
          schedule.id,
          runId,
          'reschedule',
          'webhook run deferred, reschedule not saved',
          error,
        );
      }
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(updated.id, updated);
      } else if (updated !== undefined) this.activeSchedules.delete(schedule.id);
      this.emitEvent({
        type: 'deferred',
        scheduleId: schedule.id,
        runId,
        ...(!timed && updated && updated.lastFiredAt === schedule.lastFiredAt
          ? { revertedFire: { firedAt, lastFiredAt: updated.lastFiredAt } } : {}),
        ...(deferReason ? { deferReason } : {}),
        ...(deferral ? { consecutiveDeferrals: deferral.count } : {}),
      });
      this.retireProcesses(updated);
      this.emitScheduleChanged(schedule.id, (timed ? updated?.status === 'expired' : updated?.status !== schedule.status) ? updated : undefined);
      return { runId, deferred: true };
    }
    if (!controller.signal.aborted || stallAborted) {
      this.consecutiveDeferrals.delete(schedule.id);
    }

    const quietSuccess = residentQuiet || this.silencedRuns.has(runId);
    const persistedResultText = timed && dispatch.sleepCatchUpPlannedAt !== undefined
      ? appendScheduleSleepCatchUpNote(resultText, dispatch.sleepCatchUpPlannedAt)
      : resultText;
    let skippedPersisted = false;
    try {
      if (stallAborted) {
        const errorMsg = this.describeStallAbort(runError);
        try {
          await this.persistFailedRun(runId, {
            status: 'failed',
            finishedAt,
            errorMsg,
            ...(knownSessionId ? { sessionId: knownSessionId } : {}),
          });
          this.emitFailed(schedule.id, runId, errorMsg, knownSessionId);
        } finally {
          if (this.needsForcedFailureNotification(runId)) {
            void this.notifyForcedFailure(schedule.id, runId, errorMsg);
          }
        }
      } else if (wasAborted) {
        await this.persistFailedRun(runId, {
          status: 'aborted',
          finishedAt,
          errorMsg: queueInterrupted && !controller.signal.aborted
            ? runError
            : 'cancelled by user (schedule deleted or paused)',
          readAt: finishedAt,
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, 'aborted', knownSessionId);
      } else if (runError !== undefined) {
        const quietDispatchFailure = dispatchFailureSettlement === 'quiet';
        const quietFailure = quietDispatchFailure || this.quietFailedRuns.has(runId);
        if (!quietDispatchFailure) await this.persistFailedRun(runId, {
          status: 'failed',
          finishedAt,
          errorMsg: runError,
          ...(dispatchFailureSettlement === 'restore-notice'
            ? { readAt: undefined, preRunHookResult: lastNonHostPersistedHookResult }
            : quietFailure ? { readAt: finishedAt } : {}),
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        if (!quietDispatchFailure) this.emitFailed(schedule.id, runId, runError, knownSessionId, quietFailure);
      } else if (skipped) {
        await this.storage.updateRun(runId, {
          status: 'skipped',
          sessionId: sessionId || undefined,
          finishedAt,
          costAttribution: 'zero',
          resultText: persistedResultText,
          readAt: finishedAt,
        });
        skippedPersisted = true;
      } else {
        const finalSessionId = timed ? sessionId ?? '' : sessionId;
        await this.storage.updateRun(runId, {
          status: 'success',
          ...(recovery ? { errorMsg: undefined } : {}),
          sessionId: finalSessionId,
          finishedAt,
          resultText: persistedResultText,
          ...(quietSuccess ? { readAt: finishedAt } : {}),
        });
        this.schedulesWithKnownCleanCheck.add(schedule.id);
        this.emitEvent({
          type: 'completed',
          scheduleId: schedule.id,
          runId,
          sessionId: finalSessionId ?? '',
          ...(quietSuccess ? { silenced: true } : {}),
        });
      }
    } catch (err) {
      if (stallAborted || wasAborted || runError !== undefined) {
        this.emitFailed(
          schedule.id, runId,
          stallAborted ? this.describeStallAbort(runError) : wasAborted ? 'aborted' : runError!,
          knownSessionId,
          this.quietFailedRuns.has(runId),
        );
      }
      if (!timed) throw err;
      this.logger?.error?.(
        'scheduler: run terminal persistence failed; continuing so the schedule still gets replanned',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId: schedule.id,
          runId,
          error: String(err),
        },
      );
    }
    const silenced = this.silencedRuns.has(runId) || quietSuccess;
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);

    const replanInterruptedQueue = timed && queueInterrupted && !controller.signal.aborted;
    if (timed && wasAborted && !stallAborted && !replanInterruptedQueue) return { runId };

    const finish = () =>
      this.finishRunSchedule(
        schedule,
        runId,
        firedAt,
        finishedAt,
        timed ? 'automatic' : recovery ? 'recovery' : !options?.webhook && options?.trigger?.source === 'pr-status' ? 'pr-watch' : 'run-now',
        options?.trigger,
        timed ? dispatch.plannedFireAt : undefined,
        timed ? dispatch.scheduledIntervalMs : undefined,
        replanInterruptedQueue && !stallAborted,
        skipped ? nextCheckAt : undefined,
        {
          backoffMs: !wasAborted && !stallAborted && runError !== undefined ? persistentBackoffMs : undefined,
          resetGenAtStart: persistentResetGenAtStart,
          expectedScheduleRevision,
          expectedUpdatedAt,
          persistedHookResult: timed ? lastNonHostPersistedHookResult : undefined,
          ...(!timed ? {
            rearmIfBackedOff: !recovery && !wasAborted && !stallAborted && runError === undefined && nextCheckAt === undefined,
            hadInMemoryBackoffAtStart: dispatch.hadInMemoryBackoffAtStart,
          } : {}),
        },
      );
    if (skippedPersisted) {
      this.consecutivePermissionBlocks.delete(schedule.id);
      await this.finishSkippedRun(schedule, runId, sessionId ?? '', preRunCheckSucceeded, finish);
    } else {
      let updated: Schedule | null | undefined;
      const quietError = !wasAborted && !stallAborted && dispatchFailureSettlement === 'quiet' ? runError : undefined;
      try {
        if (timed || !wasAborted || stallAborted) updated = await finish();
      } finally {
        if (quietError !== undefined) {
          const nextAt = updated?.nextFireAt;
          const rearmed = updated?.status === 'active' && recheckQuietConfig(updated) === quietConfig
            && nextAt !== undefined && Number.isFinite(nextAt)
            && nextAt <= finishedAt + 2 * schedule.intervalMs!;
          if (!rearmed) {
            await this.persistFailedRun(runId, { readAt: undefined, preRunHookResult: lastNonHostPersistedHookResult })
              .catch(error => this.logger?.warn?.('scheduler: could not restore recheck failure after replanning', { runId, error: String(error) }));
            if (this.needsForcedFailureNotification(runId)) void this.notifyForcedFailure(schedule.id, runId, quietError);
          }
          this.emitFailed(schedule.id, runId, quietError, knownSessionId, rearmed);
        }
      }
      const completedCleanly = !wasAborted && !stallAborted && runError === undefined;
      if (!completedCleanly && !deferred) this.consecutivePermissionBlocks.delete(schedule.id);
      const autoPaused = completedCleanly
        ? await this.handlePermissionBlockCircuitBreaker(schedule, runId, updated ?? null, permissionBlocked)
        : false;
      if (!autoPaused) {
        this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
      }
    }
    if (!timed) await dispatch.releaseUnownedPausedHolder(wasAborted);
    return { runId, ...(silenced ? { silenced: true } : {}) };
  }

  private async tryQuietRecheckDispatchFailure(
    schedule: Schedule, runId: string, firedAt: number, sessionId: string, errorMsg: string,
    hook: PreRunHookRunResult | undefined,
    getNextFireAt: (current: Schedule, now: number, interval: number) => number | undefined, signal: AbortSignal,
    quietRevision: Schedule['scheduleRevision'], quietConfig: string, assertCurrent?: () => void,
  ): Promise<'quiet' | 'restore-notice' | undefined> {
    if (hook?.decision !== 'run' || hook.exitCode !== 0 || hook.recheckPending !== true
      || hook.checkSucceeded !== true || hook.automationHost?.hostOnly || signal.aborted
      || schedule.targetSessionId !== sessionId || !this.storage.hasFailureSinceSuccess) return;
    let attemptedQuietWrite = false;
    try {
      if (await this.storage.hasFailureSinceSuccess(schedule.id, firedAt)) return;
      const current = await this.storage.get(schedule.id);
      const interval = current?.intervalMs;
      const now = this.clock.now();
      if (!current || current.status !== 'active' || current.manual || !current.recurring
        || current.targetSessionId !== sessionId || current.scheduleRevision !== quietRevision
        || current.updatedAt !== schedule.updatedAt || recheckQuietConfig(current) !== quietConfig
        || interval === undefined || !(interval > 0 && interval <= 300_000)) return;
      const nextFireAt = getNextFireAt(current, now, interval);
      const recentDeadline = now + 2 * interval;
      if (nextFireAt === undefined || !Number.isFinite(nextFireAt) || nextFireAt > recentDeadline
        || beforeDeadline(current, Math.max(recentDeadline, current.nextFireAt ?? 0)) === undefined) return;
      assertCurrent?.();
      if (signal.aborted || !this.inflightAttempts.has(runId)) return;
      attemptedQuietWrite = true;
      const settled = await this.storage.updateRun(runId, {
        status: 'failed', sessionId, errorMsg, finishedAt: now, readAt: now,
        preRunHookResult: { ...hook, transientQuiet: true },
      });
      return settled?.status === 'failed' && settled.preRunHookResult?.transientQuiet === true ? 'quiet' : 'restore-notice';
    } catch (error) {
      this.logger?.warn?.('scheduler: could not persist quiet recheck dispatch failure', { runId, error: String(error) });
      if (attemptedQuietWrite) return 'restore-notice';
    }
  }

  private async persistFailedRun(runId: string, patch: Partial<ScheduleRun>): Promise<void> {
    try {
      await this.storage.updateRun(runId, patch);
    } catch (error) {
      this.logger?.warn?.('scheduler: retrying failed run terminal persistence', { runId, error: String(error) });
      await this.storage.updateRun(runId, patch);
    }
  }

  private async finishAbortedBeforeDispatch(
    schedule: Schedule, runId: string, errorMsg: string, recoverySessionId?: string,
  ): Promise<void> {
    if (this.consumeAbandonedRun(runId)) return;
    this.updateInflightAttempt(runId, 'finalizing');
    const finishedAt = this.clock.now();
    const sessionId = this.resolveTerminalSessionId(runId, recoverySessionId, schedule.targetSessionId);
    try {
      await this.persistFailedRun(runId, {
        status: 'aborted', finishedAt, readAt: finishedAt, errorMsg,
        ...(sessionId ? { sessionId } : {}),
      });
    } catch (err) {
      this.logger?.error?.('scheduler: pre-dispatch abort terminal persistence failed', {
        scheduleId: schedule.id, runId, reason: errorMsg, error: String(err),
      });
    }
    this.emitFailed(schedule.id, runId, 'aborted', sessionId, true);
  }

  private async finishSkippedRun(
    schedule: Schedule,
    runId: string,
    sessionId: string,
    preRunCheckSucceeded: boolean,
    finish: () => Promise<Schedule | null>,
  ): Promise<void> {
    let updated: Schedule | null = null;
    try {
      updated = await finish();
    } finally {
      const recoversPotentialFailure =
        preRunCheckSucceeded && !this.schedulesWithKnownCleanCheck.has(schedule.id);
      if (preRunCheckSucceeded) this.schedulesWithKnownCleanCheck.add(schedule.id);
      this.emitEvent({
        type: 'skipped',
        scheduleId: schedule.id,
        runId,
        sessionId,
        ...(updated
          ? {
              lastFiredAt: updated.lastFiredAt,
              lastFinishedAt: updated.lastFinishedAt,
              nextFireAt: updated.nextFireAt,
            }
          : {}),
        ...(preRunCheckSucceeded ? { preRunCheckSucceeded: true } : {}),
      });
      const statusChanged = updated?.status !== schedule.status;
      if (statusChanged || recoversPotentialFailure) {
        this.emitScheduleChanged(schedule.id, statusChanged ? updated : undefined);
      }
    }
  }

  private async updateSchedulingSnapshot(
    id: string,
    buildPatch: (current: Schedule) => Partial<Schedule>,
  ): Promise<Schedule | null> {
    for (;;) {
      const current = await this.storage.get(id);
      if (!current) return null;
      const updated = await this.storage.update(id, buildPatch(current), current);
      if (updated) {
        this.clearWebhookDeferredFailureLogs(id, 'reschedule');
        return updated;
      }
    }
  }

  private async finishRunSchedule(
    schedule: Schedule,
    runId: string,
    firedAt: number,
    finishedAt: number,
    source: 'automatic' | 'pr-watch' | 'run-now' | 'recovery',
    watchTrigger?: ScheduleRunTrigger,
    plannedFireAt?: number,
    scheduledIntervalMs?: number,
    interruptedAutomaticRun = false,
    hintNextCheckAt?: number,
    persistentBackoff?: {
      backoffMs?: number;
      resetGenAtStart: number;
      expectedScheduleRevision?: number;
      expectedUpdatedAt?: number;
      persistedHookResult?: PreRunHookRunResult;
      rearmIfBackedOff?: boolean;
      hadInMemoryBackoffAtStart?: number;
    },
  ): Promise<Schedule | null> {
    const validHintNextCheckAt =
      typeof hintNextCheckAt === 'number' &&
      Number.isFinite(hintNextCheckAt) &&
      hintNextCheckAt > finishedAt
        ? Math.min(Math.ceil(hintNextCheckAt), finishedAt + MAX_NEXT_CHECK_AHEAD_MS)
        : undefined;
    const getHint = (current: Schedule) => {
      const hint = beforeDeadline(current, validHintNextCheckAt);
      if (hint === undefined) return undefined;
      const degraded = this.inflightAttempts.get(runId)?.degradedPrUrls;
      if (degraded && schedulePrTriggers(current).some((trigger) =>
        degraded === true || degraded.has(trigger.url.toLowerCase()))) {
        return Math.min(hint, this.normalPrNextCheckAt(current, finishedAt));
      }
      return hint;
    };
    let rearmBackedOffNextFireAt: number | undefined;
    if (
      persistentBackoff?.rearmIfBackedOff &&
      validHintNextCheckAt === undefined &&
      this.currentPersistentPrecheckGeneration(schedule.id) === persistentBackoff.resetGenAtStart
    ) {
      const latest = await this.storage.get(schedule.id);
      if (
        latest &&
        latest.status === 'active' &&
        latest.recurring &&
        !latest.manual &&
        latest.nextFireAt !== undefined
      ) {
        const backedOff =
          persistentBackoff.hadInMemoryBackoffAtStart === latest.nextFireAt ||
          await this.ownsPersistedPersistentBackoff(schedule.id, latest.nextFireAt, runId);
        if (backedOff) {
          rearmBackedOffNextFireAt = latest.nextFireAt;
        }
      }
    }
    let appliedStretchedHint = false;
    let appliedPersistentBackoffAt: number | undefined;
    let updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
      appliedStretchedHint = false;
      appliedPersistentBackoffAt = undefined;
      const nextCheckAt = getHint(current);
      if (interruptedAutomaticRun && (current.status !== 'active' || !current.recurring || current.manual ||
          current.nextFireAt !== undefined)) return {};
      const ownsSchedule = source === 'automatic' || (source === 'recovery' &&
        !current.manual && (current.lastFiredAt === undefined || current.lastFiredAt < firedAt));
      const patch: Partial<Schedule> = { lastFinishedAt: finishedAt };
      const persistentGuardMatches =
        persistentBackoff !== undefined &&
        this.currentPersistentPrecheckGeneration(schedule.id) === persistentBackoff.resetGenAtStart &&
        (persistentBackoff.expectedScheduleRevision === undefined ||
          current.scheduleRevision === persistentBackoff.expectedScheduleRevision) &&
        (persistentBackoff.expectedUpdatedAt === undefined ||
          current.updatedAt === persistentBackoff.expectedUpdatedAt);
      const rescheduledOnce = current.status === 'active' && !current.recurring && !current.manual &&
        current.nextFireAt !== undefined &&
        (!sameFireTiming(schedule, current) || (source === 'recovery' && schedule.nextFireAt !== undefined));
      if (ownsSchedule && rescheduledOnce) {
        patch.lastFiredAt = undefined;
      } else if (ownsSchedule) {
        patch.lastFiredAt = interruptedAutomaticRun
          ? Math.max(current.lastFiredAt ?? firedAt, firedAt)
          : firedAt;
        if (current.recurring) {
          let nextAt: number;
          if (nextCheckAt !== undefined) {
            nextAt = nextCheckAt;
            appliedStretchedHint = nextCheckAt === validHintNextCheckAt;
          } else if (current.intervalMs !== undefined) {
            nextAt = nextAutomaticIntervalFire(current, firedAt, finishedAt, current.intervalMs,
              source === 'automatic' ? plannedFireAt : undefined, scheduledIntervalMs);
          } else {
            nextAt = nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone);
          }
          if (
            nextCheckAt === undefined &&
            persistentGuardMatches &&
            persistentBackoff?.backoffMs !== undefined
          ) {
            const backoffAt = Math.min(
              finishedAt + persistentBackoff.backoffMs,
              finishedAt + MAX_NEXT_CHECK_AHEAD_MS,
            );
            if (backoffAt > nextAt) {
              nextAt = backoffAt;
              appliedPersistentBackoffAt = beforeDeadline(current, nextAt);
            }
          }
          patch.nextFireAt = beforeDeadline(current, nextAt);
        } else if (current.status !== 'paused') {
          patch.status = 'expired';
          patch.nextFireAt = undefined;
        }
      } else if (
        source === 'pr-watch' &&
        current.status === 'active' &&
        current.recurring &&
        !current.manual &&
        current.nextFireAt !== undefined &&
        sameSingleWatchedPr(current, watchTrigger)
      ) {
        if (nextCheckAt !== undefined) {
          patch.nextFireAt = nextCheckAt;
          appliedStretchedHint = nextCheckAt === validHintNextCheckAt;
        } else if (current.intervalMs !== undefined) {
          patch.nextFireAt = beforeDeadline(current, finishedAt + current.intervalMs);
        } else if (current.nextFireAt <= finishedAt) {
          patch.nextFireAt = beforeDeadline(
            current,
            nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone),
          );
        }
      }
      if (
        !ownsSchedule &&
        patch.nextFireAt === undefined &&
        rearmBackedOffNextFireAt !== undefined &&
        persistentGuardMatches &&
        current.status === 'active' &&
        current.recurring &&
        !current.manual &&
        current.nextFireAt === rearmBackedOffNextFireAt
      ) {
        const normalNextAt = this.normalPrNextCheckAt(current, finishedAt);
        if (current.nextFireAt > normalNextAt) {
          patch.nextFireAt = beforeDeadline(current, normalNextAt);
        }
      }
      if (current.status === 'expired' || (current.status === 'active' && hasExpired(current, finishedAt))) {
        patch.status = 'expired';
        patch.nextFireAt = undefined;
        appliedStretchedHint = false;
        appliedPersistentBackoffAt = undefined;
      }
      return patch;
    });
    if (
      appliedPersistentBackoffAt !== undefined &&
      updated?.status === 'active' &&
      updated.nextFireAt === appliedPersistentBackoffAt
    ) {
      const entry = this.persistentPrecheck.get(schedule.id);
      if (
        entry?.state &&
        persistentBackoff &&
        entry.generation === persistentBackoff.resetGenAtStart
      ) {
        entry.state.backoffUntil = appliedPersistentBackoffAt;
      }
      if (persistentBackoff?.persistedHookResult) {
        await this.storage.updateRun(runId, {
          preRunHookResult: {
            ...persistentBackoff.persistedHookResult,
            persistentBackoffUntil: appliedPersistentBackoffAt,
          },
        }).catch((err) => {
          this.logger?.warn?.('persist persistentBackoffUntil failed', {
            scheduleId: schedule.id,
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
    if (
      updated?.status === 'active' &&
      appliedStretchedHint &&
      validHintNextCheckAt !== undefined &&
      updated.nextFireAt === validHintNextCheckAt &&
      getHint(updated) !== validHintNextCheckAt
    ) {
      this.activeSchedules.set(updated.id, updated);
      updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
        if (
          current.status !== 'active' ||
          !current.recurring ||
          current.manual ||
          current.nextFireAt !== validHintNextCheckAt
        ) {
          return {};
        }
        const nextCheckAt = getHint(current);
        return nextCheckAt !== undefined && nextCheckAt < validHintNextCheckAt
          ? { nextFireAt: nextCheckAt }
          : {};
      });
    }
    if (updated?.status === 'active') this.activeSchedules.set(updated.id, updated);
    else {
      this.activeSchedules.delete(schedule.id);
      this.retireResident(updated, runId);
      this.retireProcesses(updated);
    }
    return updated;
  }

  async dispatchEvent(id: string, event: ScheduleDispatchEvent): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    const options: RunNowOptions = event.kind === 'webhook'
      ? { webhook: event.webhook, onRunCreated: event.onRunCreated }
      : { trigger: event.trigger, expectedSchedule: event.expectedSchedule, mrObservation: event.mrObservation };
    return this.dispatchRun(id, { ...options, deferToCaller: true }, true);
  }

  async runNow(id: string, options?: RunNowOptions): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    const automaticRunNow = Boolean(
      options?.webhook || (options?.deferToCaller && options?.trigger?.source === 'pr-status'),
    );
    return this.dispatchRun(id, options, automaticRunNow);
  }

  private async dispatchRun(id: string, options: RunNowOptions | undefined, automaticRunNow: boolean): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    const runId = this.generateId();
    const manualAdmissionBypass = !automaticRunNow && !options?.deferToCaller;
    while (this.expiredPruneBarrier) await this.expiredPruneBarrier;
    if (this.pendingProcessReleases.has(id) ||
        (this.pendingResidentReleases.has(id) && !this.residentTeardownFences.has(id))) {
      if (automaticRunNow) return { runId, deferred: true };
      throw new Error(`Scheduler process release is pending (scheduleId=${id})`);
    }
    if (this.stopRequested) {
      if (automaticRunNow) return { runId, deferred: true };
      throw new Error(`scheduler stopped; refusing runNow (scheduleId=${id})`);
    }
    const assertFireContext = this.captureFireContext?.();
    let loaded: Schedule | undefined;
    let precheckOnly = false;
    let detached = false;
    this.beginInflightAttempt({
      scheduleId: id, runId, source: 'run-now', phase: 'loading', scheduleAttributed: false,
      bypassExecutionSlotGate: true,
    });
    const settlement = Promise.withResolvers<void>();
    this.attemptSettlements.set(runId, settlement.promise);
    if (automaticRunNow) this.automaticRunNowLoading.add(runId);
    try {
    if (automaticRunNow) {
      const generation = this.lifecycleGeneration;
      const current = await this.storage.get(id);
      this.automaticRunNowLoading.delete(runId);
      if (this.stopRequested || this.lifecycleGeneration !== generation || this.claimTeardownAbortedRunIds.has(runId) ||
          [...this.inflightAttempts.values()].some(attempt => attempt.scheduleId === id && attempt.runId !== runId &&
            !this.automaticRunNowLoading.has(attempt.runId))) {
        return { runId, deferred: true };
      }
      if (!current) throw new Error(`Schedule not found: ${id}`);
      if (current.status !== 'active') return { runId, deferred: true };
      loaded = current;
      this.updateInflightAttempt(runId, 'loading', current);
      precheckOnly = this.usesPrecheckPool(current);
      if (!(this.availableAdmissionSlots(precheckOnly) > 0)) return { runId, deferred: true };
    }
      const attempt = this.inflightAttempts.get(runId);
      if (attempt) {
        attempt.bypassExecutionSlotGate = manualAdmissionBypass;
        if (precheckOnly) attempt.precheckOnly = true;
      }
      return await this.runNowInner(id, runId, options, undefined, this.runner, assertFireContext, loaded, () => {
        detached = true;
      });
    } finally {
      this.automaticRunNowLoading.delete(runId);
      if (!detached) this.finishInflightAttempt(runId);
      this.attemptSettlements.delete(runId);
      settlement.resolve();
    }
  }

  async resumeInterruptedRun(
    sessionId: string,
    runner: ScheduleRunner = this.runner,
    expectedRunId?: string,
  ): Promise<{ completion: Promise<{ runId: string; deferred?: boolean }> } | null> {
    if (!this.storage.claimInterruptedRun || !this.started) return null;
    if (this.manualContinuations.has(sessionId)) {
      throw new Error('Interrupted scheduled run is already continuing');
    }
    this.manualContinuations.set(sessionId, null);
    try {
      const assertFireContext = this.captureFireContext?.();
      const run = await this.storage.claimInterruptedRun(sessionId, this.clock.now(), expectedRunId);
      if (!run) {
        this.manualContinuations.delete(sessionId);
        return null;
      }
      if (this.pendingProcessReleases.has(run.scheduleId) || this.pendingResidentReleases.has(run.scheduleId)) {
        await this.storage.updateRun(run.id, { status: 'interrupted', errorMsg: 'scheduler process release is pending' });
        throw new Error('Scheduler process release is pending');
      }
      if (!this.started) {
        await this.storage.updateRun(run.id, { status: 'interrupted', errorMsg: 'app restarted' });
        throw new Error('scheduler stopped while resuming interrupted run');
      }
      this.manualContinuations.set(sessionId, run.id);
      this.beginInflightAttempt({
        scheduleId: run.scheduleId,
        runId: run.id,
        source: 'run-now',
        phase: 'loading',
        scheduleAttributed: false,
        targetSessionId: sessionId,
      });
      this.buildOnTurnActive(run.id)(sessionId);
      const settlement = Promise.withResolvers<void>();
      this.attemptSettlements.set(run.id, settlement.promise);
      const completion = this.runNowInner(run.scheduleId, run.id, undefined, run, runner, assertFireContext)
        .finally(() => {
          this.finishInflightAttempt(run.id);
          this.manualContinuations.delete(sessionId);
          this.attemptSettlements.delete(run.id);
          settlement.resolve();
        });
      return { completion };
    } catch (error) {
      this.manualContinuations.delete(sessionId);
      throw error;
    }
  }

  private isScheduleDispatchableInMemory(id: string): boolean {
    if (this.activeSchedules.has(id)) return true;
    for (const s of this.automaticDispatchSchedules.values()) {
      if (s.id === id) return true;
    }
    return false;
  }

  private async runNowInner(id: string, runId: string, options?: RunNowOptions, recovery?: InterruptedRunClaim, runner: ScheduleRunner = this.runner, assertFireContext = this.captureFireContext?.(), loaded?: Schedule | null, onDetached?: () => void): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    let continuationAccepted = false;
    const releaseUnownedPausedHolderFor = async (
      schedule: Schedule,
      wasAborted: boolean,
    ): Promise<void> => {
      if (
        schedule.lifecycle === 'resident' &&
        !wasAborted &&
        !this.isScheduleDispatchableInMemory(schedule.id)
      ) {
        const current = await this.storage.get(schedule.id).catch(() => undefined);
        if (current && current.status !== 'active') {
          void this.releaseResidentExecutorQuiet(current);
        }
      }
    };
    let settledSchedule: Schedule | null = null;
    let settledWasAborted = false;
    try {
    const schedule = loaded === undefined ? await this.storage.get(id) : loaded;
    settledSchedule = schedule;
    if (!schedule || (schedule.source === 'bot' && !options?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(options?.expectedSchedule, schedule);
    this.assertScheduleAvailable?.(schedule);
    if (recovery && schedule.status !== 'active') {
      await this.storage.updateRun(runId, { status: 'interrupted', errorMsg: 'app restarted' });
      return { runId, deferred: true };
    }
    const enterPrecheck = !recovery && this.usesPrecheckPool(schedule);
    const attempt = this.inflightAttempts.get(runId);
    if (enterPrecheck && attempt) attempt.precheckOnly = true;
    this.updateInflightAttempt(runId, 'persisting', schedule, recovery?.sessionId);
    if (attempt && recovery?.standaloneSessionId && recovery.standaloneSessionId === recovery.sessionId &&
        !schedule.targetSessionId && !schedule.persistentSession) {
      attempt.recoveredStandaloneSessionId = recovery.standaloneSessionId;
    }
    const dispatchableAtEntry = !recovery && this.isScheduleDispatchableInMemory(schedule.id);
    const firedAt = recovery?.firedAt ?? this.clock.now();
    if (!recovery) {
      const triggerSource = options?.webhook ? 'webhook' : options?.trigger?.source === 'pr-status' ? 'pr-status' : undefined;
      await this.storage.insertRun(initialDispatchRun(schedule, runId, firedAt, triggerSource, options?.mrObservation));
    }
    if (!recovery && options?.onRunCreated) {
      try {
        await options.onRunCreated(runId);
      } catch (error) {
        await this.storage.deleteRun(runId).catch(() => undefined);
        throw error;
      }
    }
    if (!recovery && (this.residentTeardownFences.has(schedule.id) || this.pendingProcessReleases.has(schedule.id) ||
        this.pendingResidentReleases.has(schedule.id))) {
      try {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'schedule torn down before dispatch',
        });
      } catch (err) {
        this.logger?.warn?.('scheduler: failed to mark pre-dispatch runNow aborted', {
          runId, error: String(err),
        });
      }
      this.logger?.info?.('scheduler: manual run dropped, schedule teardown in progress', {
        scheduleId: schedule.id,
        runId,
      });
      if (schedule.lifecycle === 'resident') return { runId };
      throw new Error(`scheduler stopped while starting runNow (scheduleId=${schedule.id})`);
    }
    let firedSnapshot: Schedule | null = null;
    if (!recovery) {
      try {
        firedSnapshot = await this.storage.update(schedule.id, { lastFiredAt: firedAt });
        if (firedSnapshot) this.clearWebhookDeferredFailureLogs(schedule.id, 'write');
      } catch (error) {
        if (!options?.webhook) throw error;
        this.logWebhookDeferredFailure(
          schedule.id,
          runId,
          'write',
          'webhook run not started, deferred',
          error,
        );
        try {
          await this.storage.deleteRun(runId);
          this.clearWebhookDeferredFailureLogs(schedule.id, 'delete-run');
        } catch (cleanupError) {
          this.logWebhookDeferredFailure(
            schedule.id,
            runId,
            'delete-run',
            'webhook run not started, deferred cleanup failed',
            cleanupError,
          );
        }
        return { runId, deferred: true };
      }
    }
    const hadInMemoryBackoffAtStart = !recovery
      ? this.persistentPrecheck.get(schedule.id)?.state?.backoffUntil
      : undefined;
    if (!recovery) this.resetPersistentPrecheck(schedule.id);
    const persistentResetGenAtStart = this.currentPersistentPrecheckGeneration(schedule.id);
    const expectedScheduleRevision = firedSnapshot?.scheduleRevision ?? schedule.scheduleRevision;
    const expectedUpdatedAt = firedSnapshot?.updatedAt ?? schedule.updatedAt;
    const cached = this.activeSchedules.get(schedule.id);
    if (cached && !recovery) this.activeSchedules.set(schedule.id, { ...cached, lastFiredAt: firedAt });
    return await this.executePreparedDispatch(schedule, runId, firedAt, {
      kind: 'requested', options, recovery, runner,
      persistedLastFiredAt: firedSnapshot?.lastFiredAt,
      onTurnAccepted: () => { continuationAccepted = true; },
      isTurnAccepted: () => continuationAccepted,
      dispatchableAtEntry, deletedMidWindow: firedSnapshot === null,
      onSettled: (wasAborted) => { settledWasAborted = wasAborted; },
      releaseUnownedPausedHolder: (wasAborted) => releaseUnownedPausedHolderFor(schedule, wasAborted),
      expectedScheduleRevision, expectedUpdatedAt, hadInMemoryBackoffAtStart, persistentResetGenAtStart,
    }, assertFireContext, onDetached);
    } catch (error) {
      if (settledSchedule) {
        await releaseUnownedPausedHolderFor(settledSchedule, settledWasAborted).catch(() => undefined);
      }
      if (recovery && !continuationAccepted && this.inflightAttempts.has(runId) && !this.abandonedRuns.has(runId)) {
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt: this.clock.now(), errorMsg: 'app restarted',
        });
        this.emitEvent({ type: 'changed', scheduleId: id });
      }
      throw error;
    }
  }

  async list(filter?: ListFilter): Promise<Schedule[]> {
    return (await this.storage.list(filter)).filter((schedule) => schedule.source !== 'bot');
  }

  async get(id: string): Promise<Schedule | null> {
    const schedule = await this.storage.get(id);
    return schedule?.source === 'bot' ? null : schedule;
  }

  async listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]> {
    if ((await this.storage.get(scheduleId))?.source === 'bot')
      throw new Error(`Schedule not found: ${scheduleId}`);
    return this.storage.listRuns(scheduleId, limit);
  }

  async findRun(scheduleId: string, runId: string): Promise<ScheduleRun | null> {
    if (this.storage.getRun) return this.storage.getRun(runId);
    return (await this.listRuns(scheduleId, Number.MAX_SAFE_INTEGER)).find(run => run.id === runId) ?? null;
  }

  async deleteRun(runId: string): Promise<void> {
    const target = await this.storage.deleteRun(runId, { excludeBotSchedules: true });
    if (!target) throw new Error(`Schedule run not found: ${runId}`);
    if (target.status === 'running') {
      this.logger?.warn?.('deleteRun removed a running row', { runId, scheduleId: target.scheduleId });
    }
    this.emitEvent({ type: 'changed', scheduleId: target.scheduleId });
  }

  async create(input: CreateScheduleInput): Promise<Schedule> {
    return this.createSchedule(input);
  }

  async restoreMovedSchedule(
    input: CreateScheduleInput,
    move: { id: string; paused: boolean; pendingFireAt?: number },
  ): Promise<Schedule> {
    if (!input.targetSessionId) throw new Error('Invalid moved schedule target');
    return this.serializeScheduleMutation(move.id, async () => {
      const existing = await this.storage.get(move.id);
      if (!existing) return this.createSchedule(input, move);
      if (existing.targetSessionId !== input.targetSessionId || existing.source === 'bot') {
        throw new Error('Invalid moved schedule identity');
      }
      return existing;
    });
  }

  private async createSchedule(
    input: CreateScheduleInput,
    move?: Parameters<Scheduler['restoreMovedSchedule']>[1],
  ): Promise<Schedule> {
    if ((input as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    if (input.primaryHostKey !== undefined && (typeof input.primaryHostKey !== 'string' ||
        !/^(?:public|local|org\.[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)\/[a-z0-9][a-z0-9-]{0,31}$/.test(input.primaryHostKey))) {
      throw new Error('Invalid plugin primary host key');
    }
    const prompt = input.prompt;
    if (input.primaryHostKey === undefined && (input.executionMode ?? 'agent') === 'agent' &&
        prompt?.startsWith('整理我的通讯录（cindy-contacts 插件）。') &&
        ['maintenance', 'begin', 'run_id'].every(part => prompt.includes(part)) &&
        !prompt.includes('不要传 namespace')) {
      const namespace = prompt.match(/namespace 传「([a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)」。$/)?.[1];
      if (namespace || !prompt.includes('namespace 传「')) {
        const channel = !namespace ? 'public' : namespace === 'local' ? 'local' : 'org.' + namespace;
        input = { ...input, primaryHostKey: channel + '/cindy-contacts' };
      }
    }
    input = this.normalizeManagedWorkingDir(input);
    const now = this.clock.now();
    const id = move?.id ?? this.generateId();
    this.clearWebhookDeferredFailureLogs(id);
    const manual = input.manual ?? false;
    nextCronOrMonthlyFire(input.cronExpr, now, input.timezone);
    let firstFireAt: number | undefined;
    if (!manual) {
      const pendingFireAt = input.recurring ? undefined : move?.pendingFireAt;
      firstFireAt = pendingFireAt ?? (
        input.intervalMs !== undefined
          ? now + input.intervalMs
          : nextCronOrMonthlyFire(input.cronExpr, now, input.timezone));
    }
    const inferredWorkspaceKind: Schedule['workspaceKind'] =
      input.workspaceKind ??
      (!input.targetSessionId && !input.useWorktree && !(input.workingDir ?? '').trim()
        ? 'dialogue'
        : 'project');
    const status = move?.paused ? 'paused' : hasExpired(input, now) ? 'expired' : 'active';
    const schedule: Schedule = {
      ...input,
      id,
      prompt: prompt ?? '',
      prTrigger: input.prTrigger ? normalizePrTrigger(input.prTrigger) : input.prTrigger,
      webhookTrigger: normalizeWebhookTrigger(input.webhookTrigger, undefined, this.generateId),
      workspaceKind: inferredWorkspaceKind,
      preRunHook: input.preRunHook ?? undefined,
      preRunPlugin: this.resolveNewPreRunPlugin(normalizePreRunPlugin(input.preRunPlugin) ?? undefined),
      groupDelivery: normalizeScheduleGroupDelivery(input.groupDelivery) ?? undefined,
      agentDeviceId: input.agentDeviceId ?? undefined,
      modelGroup: normalizeScheduleModelGroup(input.modelGroup),
      executionMode: input.executionMode ?? 'agent',
      lifecycle: normalizeScheduleLifecycle(input.lifecycle),
      residentConfig: normalizeScheduleResidentConfig(input.residentConfig) ?? null,
      scriptConfig: normalizeScriptConfig(input.scriptConfig),
      manual,
      persistentSession: input.persistentSession ?? false,
      silentWhenIdle: input.silentWhenIdle ?? false,
      expireAt: normalizeExpireAt(input.expireAt),
      status,
      createdAt: now,
      updatedAt: now,
      nextFireAt: status === 'active' ? beforeDeadline(input, firstFireAt) : undefined,
    };
    validateScheduleExecutionShape(schedule);
    if (schedule.targetSessionId) {
      await this.validateTargetSession?.(schedule.targetSessionId, 'create', schedule);
    }
    this.assertScheduleAvailable?.(schedule, 'create');
    await this.validateModelSelection?.(schedule);
    this.assertWorkingDirNotFenced(schedule);
    const inserted = await this.trackScheduleWrite(() => this.storage.insert(schedule));
    this.schedulesWithKnownCleanCheck.add(id);
    if (inserted.status === 'active') {
      this.activeSchedules.set(id, inserted);
      if (this.canWarmResident(inserted)) {
        void this.ensureResidentExecutorQuiet(inserted);
      }
    }
    this.emitScheduleChanged(id, inserted);
    return inserted;
  }

  async update(id: string, patch: UpdateScheduleInput, expected?: ScheduleMutationGuard): Promise<Schedule> {
    return this.serializeScheduleMutation(id, () => this.updateUnlocked(id, patch, expected));
  }

  async updateFromCurrent(
    id: string,
    buildPatch: (current: Schedule) => Promise<UpdateScheduleInput | null>,
    expected?: ScheduleMutationGuard,
    internal?: { exemptRunId: string },
  ): Promise<Schedule> {
    return this.serializeScheduleMutation(id, async () => {
      const current = await this.get(id);
      if (!current) throw new Error(`Schedule not found: ${id}`);
      assertScheduleMutationGuard(expected, current);
      this.assertInternalUpdateRun(id, internal?.exemptRunId);
      const patch = await buildPatch(current);
      if (patch === null) return current;
      return this.updateUnlocked(id, patch, expected, internal);
    });
  }

  private assertInternalUpdateRun(id: string, runId?: string): void {
    if (runId && (this.inflightAttempts.get(runId)?.scheduleId !== id ||
      this.inflightControllers.get(runId)?.signal.aborted !== false)) {
      throw new Error('Invalid update run');
    }
  }

  private resolveNewPreRunPlugin(plugin: PreRunPluginConfig | undefined): PreRunPluginConfig | undefined {
    if (!plugin) return undefined;
    if (!this.resolvePreRunPlugin) throw new Error('Plugin pre-run checks are not available');
    return { ...plugin, pluginId: this.resolvePreRunPlugin(plugin.pluginId) };
  }

  private rollbackResidentTeardown(row: Schedule, now: number, shouldEnsure?: boolean): void {
    if (row.status === 'active' && !this.activeSchedules.has(row.id)) {
      this.activeSchedules.set(row.id, this.keepInvalidScheduleQuarantined(row, now));
    }
    if (
      shouldEnsure && this.canWarmResident(row) &&
      !this.residentExecutorHolders.has(row.id) &&
      !this.residentEnsureControllers.get(row.id)?.size
    ) {
      void this.ensureResidentExecutorQuiet(row);
    }
  }

  private async updateUnlocked(
    id: string,
    patch: UpdateScheduleInput,
    expected?: ScheduleMutationGuard,
    internal?: { residentReleased?: boolean; exemptRunId?: string },
  ): Promise<Schedule> {
    if ((patch as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    patch = this.normalizeManagedWorkingDir(patch);
    if (
      patch.workspaceKind === undefined &&
      typeof patch.workingDir === 'string' &&
      patch.workingDir.trim() !== ''
    ) {
      patch = { ...patch, workspaceKind: 'project' };
    }
    while (this.pendingProcessReleases.has(id)) await this.releaseProcesses(id);
    const pendingResident = this.pendingResidentReleases.get(id);
    const now = this.clock.now();
    const updates = { ...patch, updatedAt: now } as Partial<Schedule>;
    if (Object.prototype.hasOwnProperty.call(patch, 'intervalMs') && patch.intervalMs == null) {
      updates.intervalMs = undefined;
    }
    if (patch.prTrigger) updates.prTrigger = normalizePrTrigger(patch.prTrigger);
    const expiryChanged = Object.prototype.hasOwnProperty.call(patch, 'expireAt');
    if (expiryChanged) updates.expireAt = normalizeExpireAt(patch.expireAt);
    if (Object.prototype.hasOwnProperty.call(patch, 'scriptConfig')) {
      updates.scriptConfig = normalizeScriptConfig(patch.scriptConfig);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lifecycle')) {
      updates.lifecycle = normalizeScheduleLifecycle(patch.lifecycle);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'residentConfig')) {
      updates.residentConfig = normalizeScheduleResidentConfig(patch.residentConfig) ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunHook') && patch.preRunHook === null) {
      updates.preRunHook = undefined;
    }
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    if (Object.prototype.hasOwnProperty.call(patch, 'primaryHostKey') && patch.primaryHostKey !== existing.primaryHostKey) {
      throw new Error('The automation binding cannot be changed');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'webhookTrigger')) {
      updates.webhookTrigger = normalizeWebhookTrigger(patch.webhookTrigger, existing.webhookTrigger, this.generateId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunPlugin')) {
      const next = normalizePreRunPlugin(patch.preRunPlugin) ?? undefined;
      updates.preRunPlugin = next && next.pluginId !== existing.preRunPlugin?.pluginId
        ? this.resolveNewPreRunPlugin(next)
        : next;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'groupDelivery')) {
      updates.groupDelivery = normalizeScheduleGroupDelivery(patch.groupDelivery) ?? undefined;
    }
    assertScheduleMutationGuard(expected, existing);
    if (existing.modelAgentDeviceId !== undefined && patch.modelAgentDeviceId === undefined &&
      !Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some(
        (key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== existing[key],
      )) throw new Error('Editing this scheduled model route requires a newer client');
    if (patch.executionMode === 'script' && existing.executionMode !== 'script'
      && patch.silentWhenIdle === undefined) {
      updates.silentWhenIdle = false;
    }
    if (patch.agentKind !== undefined && patch.agentKind !== existing.agentKind) {
      for (const key of ['model', 'providerId', 'effort'] as const) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) updates[key] = undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, 'fastMode')) updates.fastMode = false;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'modelGroup')) {
      updates.modelGroup = normalizeScheduleModelGroup(patch.modelGroup);
    } else if (existing.modelGroup && (
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
      || (Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
        (patch.modelAgentDeviceId ?? undefined) !== (existing.modelAgentDeviceId ?? undefined)))) {
      updates.modelGroup = undefined;
    }
    if (
      !Object.prototype.hasOwnProperty.call(patch, 'agentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
    ) {
      updates.agentDeviceId = undefined;
    } else if ((patch as { agentDeviceId?: string | null }).agentDeviceId === null) {
      updates.agentDeviceId = undefined;
    }
    const routeFields = ['modelAgentKind', 'model', 'providerId', 'effort', 'fastMode',
      'modelAgentDeviceId', 'agentDeviceId', 'modelGroup'] as const;
    const hasRoutePatch = routeFields.some(key => Object.prototype.hasOwnProperty.call(patch, key));
    if (existing.modelAgentKind === 'acp' && !existing.targetSessionId && !existing.persistentSession
      && patch.targetSessionId && !patch.persistentSession
      && !hasRoutePatch
      && (patch.agentKind === undefined || patch.agentKind === existing.agentKind)) {
      for (const key of routeFields) updates[key] = undefined;
      updates.fastMode = false;
    }
    if (existing.agentKind === 'acp' && existing.targetSessionId && !existing.persistentSession
      && Object.prototype.hasOwnProperty.call(patch, 'targetSessionId') && patch.targetSessionId == null
      && patch.agentKind === undefined && !hasRoutePatch
      && (existing.modelAgentKind || (!existing.model && !existing.providerId))) {
      updates.agentKind = existing.modelAgentKind ?? 'claude-code';
    }
    const nextCandidate: Schedule = { ...existing, ...updates };
    if (
      patch.workspaceKind === undefined &&
      nextCandidate.workspaceKind !== 'dialogue' &&
      (nextCandidate.executionMode ?? 'agent') !== 'script' &&
      !nextCandidate.targetSessionId &&
      !nextCandidate.useWorktree &&
      !(nextCandidate.workingDir ?? '').trim()
    ) {
      updates.workspaceKind = 'dialogue';
    }
    const candidate: Schedule = { ...existing, ...updates };
    validateScheduleExecutionShape(
      candidate,
      {
        checkAgentPrompt:
          Object.prototype.hasOwnProperty.call(patch, 'executionMode') ||
          Object.prototype.hasOwnProperty.call(patch, 'prompt'),
      },
    );
    if (candidate.targetSessionId) {
      await this.validateTargetSession?.(candidate.targetSessionId, 'update', candidate);
    }
    this.assertScheduleAvailable?.(candidate, 'update', existing);
    await this.validateModelSelection?.(candidate, existing);
    const shouldReactivateExpired =
      existing.status === 'expired' && !candidate.manual && !hasExpired(candidate, now) &&
      (candidate.recurring || (expiryChanged && existing.expireAt !== undefined && existing.lastFiredAt === undefined));
    if (shouldReactivateExpired) {
      updates.status = 'active';
    }
    const intervalKeyPresent = Object.prototype.hasOwnProperty.call(patch, 'intervalMs');
    const timingChanged = candidate.cronExpr !== existing.cronExpr || candidate.timezone !== existing.timezone ||
      (candidate.manual ?? false) !== (existing.manual ?? false) ||
      (candidate.intervalMs ?? undefined) !== (existing.intervalMs ?? undefined);
    const needsArm = existing.status === 'active' && !candidate.manual && existing.nextFireAt === undefined &&
      ['cronExpr', 'timezone', 'manual', 'intervalMs'].some(key => Object.prototype.hasOwnProperty.call(patch, key));
    if (
      patch.cronExpr !== undefined ||
      patch.timezone !== undefined ||
      patch.manual === false ||
      intervalKeyPresent ||
      shouldReactivateExpired
    ) {
      nextCronOrMonthlyFire(candidate.cronExpr, now, candidate.timezone);
    }
    const needsRecompute =
      (expiryChanged && existing.nextFireAt === undefined && !this.inflightByschedule.has(id)) ||
      timingChanged ||
      needsArm ||
      shouldReactivateExpired;
    let recomputeFromTo: { from: number | undefined; to: number | undefined } | null = null;
    if (needsRecompute) {
      const merged: Schedule = { ...existing, ...updates };
      const keepOnceClaim = existing.status === 'active' && !existing.manual && !existing.recurring &&
        !merged.recurring && !merged.manual && existing.nextFireAt === undefined && sameFireTiming(existing, merged) &&
        (this.inflightByschedule.has(id) || await this.hasUnfinishedOnceClaim(existing));
      if (merged.manual || keepOnceClaim) {
        updates.nextFireAt = undefined;
      } else if (
        timingChanged || needsArm || shouldReactivateExpired || expiryChanged
      ) {
        updates.nextFireAt =
          merged.intervalMs !== undefined
            ? now + merged.intervalMs
            : nextCronOrMonthlyFire(merged.cronExpr, now, merged.timezone);
      }
      recomputeFromTo = { from: existing.nextFireAt, to: updates.nextFireAt };
    } else {
      const precheckConfigChanged =
        (Object.prototype.hasOwnProperty.call(patch, 'preRunHook') &&
          stableJson(updates.preRunHook) !== stableJson(existing.preRunHook)) ||
        (Object.prototype.hasOwnProperty.call(patch, 'preRunPlugin') &&
          stableJson(updates.preRunPlugin) !== stableJson(existing.preRunPlugin)) ||
        (Object.prototype.hasOwnProperty.call(patch, 'workingDir') &&
          updates.workingDir !== existing.workingDir) ||
        (Object.prototype.hasOwnProperty.call(patch, 'targetSessionId') &&
          updates.targetSessionId !== existing.targetSessionId) ||
        (Object.prototype.hasOwnProperty.call(patch, 'prTrigger') &&
          stableJson(updates.prTrigger) !== stableJson(existing.prTrigger)) ||
        (Object.prototype.hasOwnProperty.call(patch, 'webhookTrigger') &&
          stableJson(updates.webhookTrigger) !== stableJson(existing.webhookTrigger)) ||
        (Object.prototype.hasOwnProperty.call(patch, 'executionMode') &&
          updates.executionMode !== existing.executionMode) ||
        (Object.prototype.hasOwnProperty.call(patch, 'scriptConfig') &&
          stableJson(updates.scriptConfig) !== stableJson(existing.scriptConfig));
      const merged: Schedule = { ...existing, ...updates };
      if (
        precheckConfigChanged &&
        merged.status === 'active' &&
        merged.recurring &&
        !merged.manual &&
        existing.nextFireAt !== undefined
      ) {
        let normalNextAt: number | undefined;
        try {
          normalNextAt = this.normalPrNextCheckAt(merged, now);
        } catch {
          normalNextAt = undefined;
        }
        if (normalNextAt !== undefined && existing.nextFireAt > normalNextAt) {
          const checkChanged = (['preRunHook', 'preRunPlugin', 'prTrigger', 'webhookTrigger'] as const).some(key =>
            Object.prototype.hasOwnProperty.call(patch, key) && stableJson(updates[key]) !== stableJson(existing[key]));
          const backedOffInMemory =
            this.persistentPrecheck.get(id)?.state?.backoffUntil === existing.nextFireAt;
          const backedOff =
            checkChanged || backedOffInMemory ||
            await this.ownsPersistedPersistentBackoff(id, existing.nextFireAt);
          if (backedOff) {
            updates.nextFireAt = beforeDeadline(merged, normalNextAt);
            recomputeFromTo = { from: existing.nextFireAt, to: updates.nextFireAt };
          }
        }
      }
    }
    const nextSchedule = { ...existing, ...updates };
    if (needsRecompute || expiryChanged) {
      updates.nextFireAt = beforeDeadline(nextSchedule, nextSchedule.nextFireAt);
    }
    if (nextSchedule.status === 'expired' || hasExpired(nextSchedule, now)) {
      updates.nextFireAt = undefined;
      if (nextSchedule.status === 'active') updates.status = 'expired';
    }
    this.assertWorkingDirNotFenced(nextSchedule);
    const residentImpacted =
      existing.lifecycle === 'resident' &&
      (nextSchedule.lifecycle !== 'resident' ||
        nextSchedule.executionMode !== existing.executionMode ||
        (nextSchedule.scriptConfig?.command ?? '') !== (existing.scriptConfig?.command ?? '') ||
        !scriptCapabilitiesEquals(nextSchedule.scriptConfig?.capabilities, existing.scriptConfig?.capabilities) ||
        (nextSchedule.workingDir ?? '') !== (existing.workingDir ?? '') ||
        (nextSchedule.targetSessionId ?? '') !== (existing.targetSessionId ?? '') ||
        !residentConfigEquals(
          resolveResidentConfig(nextSchedule.residentConfig),
          resolveResidentConfig(existing.residentConfig),
        ));
    const executionKeys = [
      'executionMode', 'scriptConfig', 'preRunHook', 'preRunPlugin', 'workingDir', 'workspaceKind',
      'targetSessionId', 'useWorktree', 'lifecycle', 'residentConfig', 'agentKind', 'modelAgentKind',
      'modelAgentDeviceId', 'model', 'providerId', 'agentDeviceId', 'modelGroup', 'effort', 'fastMode',
    ] as const;
    const processImpacted = Boolean(this.releaseScheduleProcesses) && ((existing.status !== 'expired' &&
      (nextSchedule.status === 'expired' || hasExpired(nextSchedule, now))) ||
      executionKeys.some(key => JSON.stringify(existing[key]) !== JSON.stringify(nextSchedule[key])));
    const teardown = residentImpacted || processImpacted || Boolean(pendingResident);
    if (teardown) {
      this.activeSchedules.delete(id);
      this.enterResidentTeardownFence(id);
    }
    let updated: Schedule | null | undefined;
    try {
      if (processImpacted) {
        try {
          await this.releaseProcesses(id, internal?.exemptRunId ? new Set([internal.exemptRunId]) : undefined);
        } catch (err) {
          this.rollbackResidentTeardown(existing, now, false);
          throw err;
        }
      }
      if (pendingResident || (residentImpacted && !internal?.residentReleased)) {
        try {
          this.abortResidentEnsure(id);
          await this.abortInflightAndWait(id, new Set(internal?.exemptRunId ? [internal.exemptRunId] : []));
          await this.releaseResidentExecutor(pendingResident?.schedule ?? existing);
        } catch (err) {
          this.rollbackResidentTeardown(existing, now, false);
          throw err;
        }
      }
      try {
        updated = await this.trackScheduleWrite(() => {
          this.assertInternalUpdateRun(id, internal?.exemptRunId);
          return this.storage.update(id, updates, existing);
        });
      } catch (err) {
        this.rollbackResidentTeardown(existing, now, residentImpacted || internal?.residentReleased);
        throw err;
      }
      if (!updated) {
        try {
          return await this.updateUnlocked(id, patch, expected, {
            residentReleased: (internal?.residentReleased ?? false) || residentImpacted,
            exemptRunId: internal?.exemptRunId,
          });
        } catch (retryErr) {
          const fresh = await this.get(id);
          if (fresh) {
            this.rollbackResidentTeardown(fresh, now, (internal?.residentReleased ?? false) || residentImpacted);
          }
          throw retryErr;
        }
      }
      this.resetPersistentPrecheck(id);
      this.refreshAutomaticDispatchSchedules(updated);
      if (updated.status === 'active') {
        this.activeSchedules.set(id, this.keepInvalidScheduleQuarantined(updated, now));
      } else {
        this.invalidScheduleIds.delete(id);
        this.activeSchedules.delete(id);
        this.retireResident(updated);
      }
    } finally {
      if (teardown) this.exitResidentTeardownFence(id);
    }
    if (updated.lifecycle === 'resident') this.runner.refreshResidentSchedule?.(updated);
    if (
      this.canWarmResident(updated) &&
      (residentImpacted || internal?.residentReleased || existing.lifecycle !== 'resident' || existing.status !== 'active')
    ) {
      await this.ensureResidentExecutorQuiet(updated);
    }
    if (replanWriteIdentity(updated) !== replanWriteIdentity(existing)) {
      this.invalidateReplanWriteReceipts(id);
    }
    if (recomputeFromTo) {
      this.logger?.info?.('scheduler: update recomputed nextFireAt', {
        scheduleId: id,
        from: recomputeFromTo.from,
        to: recomputeFromTo.to,
        fromIso: recomputeFromTo.from ? new Date(recomputeFromTo.from).toISOString() : null,
        toIso: recomputeFromTo.to ? new Date(recomputeFromTo.to).toISOString() : null,
      });
    }
    if (this.consecutiveDeferrals.delete(id)) this.emitRuntimeState();
    this.emitScheduleChanged(id, existing, updated);
    return updated;
  }

  private recordDeferral(
    scheduleId: string,
    runId: string,
    finishedAt: number,
    baseRetryMs: number,
    deferReason?: string,
  ): { retryMs: number; count: number } {
    const prev = this.consecutiveDeferrals.get(scheduleId);
    const count = (prev?.count ?? 0) + 1;
    const firstAt = prev?.firstAt ?? finishedAt;
    this.consecutiveDeferrals.set(scheduleId, { count, firstAt, lastReason: deferReason });
    const retryMs = computeDeferredRetryMs(baseRetryMs, count);
    if (count === DEFER_WARN_FIRST_COUNT || (count > DEFER_WARN_FIRST_COUNT && count % DEFER_WARN_EVERY_COUNT === 0)) {
      this.logger?.warn?.('schedule repeatedly deferred without running', {
        scheduleId,
        runId,
        consecutiveDeferrals: count,
        deferredForMs: Math.max(0, finishedAt - firstAt),
        ...(deferReason ? { deferReason } : {}),
        nextRetryMs: retryMs,
      });
    }
    return { retryMs, count };
  }

  async pause(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<Schedule> {
    return this.serializeScheduleMutation(id, () => this.pauseUnlocked(id, opts));
  }

  private async pauseUnlocked(
    id: string,
    opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true },
  ): Promise<Schedule> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    this.assertMutationAdmitted?.();
    const fenced = schedule.lifecycle === 'resident';
    if (fenced) {
      this.enterResidentTeardownFence(id);
      this.abortResidentEnsure(id);
    }
    try {
      const updated = await this.persistPaused(id);
      this.noteMutationCommitted?.();
      if (fenced) this.pendingResidentReleases.set(id, { schedule });
      const exempt = collectExemptRunIds(opts);
      await this.releaseProcesses(id, exempt);
      if (fenced) await this.releaseResidentExecutor(schedule);
      return updated;
    } finally {
      if (fenced) this.exitResidentTeardownFence(id);
    }
  }

  private async persistPaused(id: string): Promise<Schedule> {
    const updated = await this.storage.update(id, { status: 'paused', updatedAt: this.clock.now() });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    this.resetPersistentPrecheck(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.consecutivePermissionBlocks.delete(id);
    this.activeSchedules.delete(id);
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async resume(id: string, expected?: ScheduleMutationGuard): Promise<Schedule> {
    return this.serializeScheduleMutation(id, () => this.resumeUnlocked(id, expected));
  }

  private async resumeUnlocked(id: string, expected?: ScheduleMutationGuard): Promise<Schedule> {
    while (this.pendingProcessReleases.has(id)) await this.releaseProcesses(id);
    const pendingResident = this.pendingResidentReleases.get(id);
    if (pendingResident) await this.releaseResidentExecutor(pendingResident.schedule);
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(expected, existing);
    if (this.canManageAutomaticSchedule?.(existing) !== false) this.assertScheduleAvailable?.(existing, 'resume');
    const now = this.clock.now();
    nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    const next = existing.manual
      ? undefined
      : existing.intervalMs !== undefined
        ? now + existing.intervalMs
        : nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    const updated = await this.storage.update(id, {
      status: hasExpired(existing, now) ? 'expired' : 'active',
      updatedAt: now,
      nextFireAt: hasExpired(existing, now) ? undefined : beforeDeadline(existing, next),
    });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    this.resetPersistentPrecheck(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.consecutivePermissionBlocks.delete(id);
    if (updated.status === 'active') this.activeSchedules.set(id, updated);
    else this.activeSchedules.delete(id);
    if (this.canWarmResident(updated)) {
      await this.ensureResidentExecutorQuiet(updated);
    }
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async settleMovedSchedule(
    id: string,
    decide: (current: Schedule | null) => 'delete' | 'pause' | 'keep',
  ): Promise<'deleted' | 'paused' | 'kept'> {
    return this.serializeScheduleMutation(id, async () => {
      const current = await this.storage.get(id);
      const decision = decide(current && current.source !== 'bot' ? current : null);
      if (decision === 'keep' || !current) return 'kept';
      if (decision === 'delete') {
        await this.deleteUnlocked(id);
        return 'deleted';
      }
      await this.pauseUnlocked(id);
      return 'paused';
    });
  }

  async delete(id: string): Promise<void>;
  async delete(id: string, opts: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true } | undefined): Promise<ScheduleClosureFailure | undefined>;
  async delete(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | void> {
    return this.serializeScheduleMutation(id, () => this.deleteUnlocked(id, opts));
  }

  private keepInvalidScheduleQuarantined(
    schedule: Schedule,
    now: number,
    validate = false,
  ): Schedule {
    const wasKnownInvalid = this.invalidScheduleIds.has(schedule.id);
    if (!validate && !wasKnownInvalid) return schedule;
    try {
      computeNextFireAt(schedule, now);
      this.invalidScheduleIds.delete(schedule.id);
      return schedule;
    } catch (err) {
      this.invalidScheduleIds.add(schedule.id);
      if (!wasKnownInvalid) {
        this.logger?.warn?.('scheduler: quarantined invalid active schedule during DB sync', {
          scheduleId: schedule.id,
          error: String(err),
        });
      }
      return { ...schedule, nextFireAt: undefined };
    }
  }

  private async deleteUnlocked(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | undefined> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    this.assertMutationAdmitted?.();
    const fenced = schedule.lifecycle === 'resident';
    if (fenced) {
      this.enterResidentTeardownFence(id);
      this.abortResidentEnsure(id);
    }
    try {
      await this.persistPaused(id);
      if (fenced) this.pendingResidentReleases.set(id, { schedule });
      const exempt = collectExemptRunIds(opts);
      await this.releaseProcesses(id, exempt);
      const inflight = this.inflightByschedule.get(id);
      let matchedRunId: string | undefined;
      if (inflight && exempt.size > 0) {
        for (const runId of exempt) {
          if (inflight.has(runId)) {
            matchedRunId = runId;
            break;
          }
        }
      }
      const ownSession = matchedRunId ? this.runIdToSessionId.get(matchedRunId) : undefined;
      const previousFailure = ownSession
        ? await this.storage.latestClosureFailure?.(id, ownSession).catch(() => undefined)
        : undefined;
      if (fenced) {
        await this.releaseResidentExecutor(schedule);
      }
      await this.storage.delete(id);
      this.forgetDeletedSchedule(id, schedule);
      return previousFailure;
    } finally {
      if (fenced) this.exitResidentTeardownFence(id);
    }
  }

  private forgetDeletedSchedule(id: string, schedule?: Schedule): void {
    this.clearWebhookDeferredFailureLogs(id);
    this.invalidScheduleIds.delete(id);
    this.schedulesWithKnownCleanCheck.delete(id);
    this.resetPersistentPrecheck(id, { deleteEntry: true });
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.consecutivePermissionBlocks.delete(id);
    this.pendingReplans.delete(id);
    this.replanLatestIssue.delete(id);
    this.replanWriteReceipts.delete(id);
    this.activeSchedules.delete(id);
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, schedule);
  }

  private async serializeScheduleMutation<T>(id: string, mutation: () => Promise<T>): Promise<T> {
    while (this.expiredPruneBarrier) await this.expiredPruneBarrier;
    const previous = this.scheduleMutationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.scheduleMutationTails.set(id, tail);

    await previous;
    try {
      return await mutation();
    } finally {
      release();
      if (this.scheduleMutationTails.get(id) === tail) {
        this.scheduleMutationTails.delete(id);
      }
    }
  }

  getInflightRunAttributions(): readonly SchedulerInflightRunAttribution[] {
    return [...this.inflightAttempts.values()].map((attempt) => ({
      runId: attempt.runId,
      scheduleId: attempt.scheduleId,
      phase: attempt.phase,
      scheduleAttributed: attempt.scheduleAttributed === true,
      ...(attempt.targetSessionId ? { targetSessionId: attempt.targetSessionId } : {}),
      ...(attempt.workingDir ? { workingDir: attempt.workingDir } : {}),
    }));
  }

  hasInflightRunForSession(sessionId: string, excludeRunId?: string): boolean {
    const continuationRunId = this.manualContinuations.get(sessionId);
    if (continuationRunId !== undefined && continuationRunId !== excludeRunId) return true;
    for (const attempt of this.inflightAttempts.values()) {
      if (excludeRunId && attempt.runId === excludeRunId) continue;
      if (attempt.phase === 'finalizing') continue;
      if (
        attempt.targetSessionId === sessionId ||
        this.runIdToSessionId.get(attempt.runId) === sessionId ||
        this.runIdToBoundSessionId.get(attempt.runId) === sessionId
      ) {
        return true;
      }
      if (!attempt.scheduleAttributed && !attempt.targetSessionId) {
        const snapshot = this.currentScheduleSnapshot(attempt.scheduleId);
        if (!snapshot || snapshot.targetSessionId === sessionId) return true;
      }
    }
    return false;
  }

  async withWorkingDirFence<T>(fence: WorktreeWorkingDirFence, run: () => Promise<T>): Promise<T> {
    this.workingDirFences.add(fence);
    try {
      const pending = [...this.pendingScheduleWrites];
      if (pending.length > 0) await Promise.allSettled(pending);
      return await run();
    } finally {
      this.workingDirFences.delete(fence);
    }
  }

  private assertWorkingDirNotFenced(schedule: Pick<Schedule, 'workingDir'>): void {
    if (!schedule.workingDir || this.workingDirFences.size === 0) return;
    for (const fence of this.workingDirFences) {
      if (fence.matchesWorkingDir(schedule.workingDir)) {
        throw new Error('Worktree is currently hibernating; retry after hibernation finishes');
      }
    }
  }

  private isRunFenced(target: {
    targetSessionId?: string;
    workingDir?: string;
    expectedPreRunWorkingDir?: string;
  }): boolean {
    if (this.workingDirFences.size === 0) return false;
    for (const fence of this.workingDirFences) {
      if (target.targetSessionId && fence.targetSessionId === target.targetSessionId) return true;
      if (target.workingDir && fence.matchesWorkingDir(target.workingDir)) return true;
      if (target.expectedPreRunWorkingDir && fence.matchesWorkingDir(target.expectedPreRunWorkingDir)) return true;
    }
    return false;
  }

  private trackScheduleWrite<T>(write: () => Promise<T>): Promise<T> {
    const promise = write();
    this.pendingScheduleWrites.add(promise);
    return promise.finally(() => {
      this.pendingScheduleWrites.delete(promise);
    });
  }

  getRuntimeSnapshot(): SchedulerRuntimeSnapshot {
    return {
      schedulerInstanceId: this.schedulerInstanceId,
      ...(this.processId !== undefined ? { processId: this.processId } : {}),
      inFlight: this.inflightAttempts.size,
      slotsInUse: this.countSlotsInUse(),
      maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      prechecksInUse: this.countPrechecksInUse(),
      maxConcurrentPrechecks: this.maxConcurrentPrechecks,
      inFlightRuns: [...this.inflightAttempts.values()].map((attempt) => ({
        scheduleId: attempt.scheduleId,
        scheduleName: attempt.scheduleName,
        runId: attempt.runId,
        source: attempt.source,
        executionMode: attempt.executionMode,
        startedAt: attempt.startedAt,
        slotWaitMs: attempt.slotWaitMs,
        phase: attempt.phase,
        lastProgressAt: attempt.lastProgressAt,
      })),
      waitingSchedules: [...this.waitingSchedules.values()].map((waiting) => ({ ...waiting })),
      deferredSchedules: [...this.consecutiveDeferrals.entries()].map(([scheduleId, deferral]) => {
        const active = this.activeSchedules.get(scheduleId);
        return {
          scheduleId,
          scheduleName: active?.name ?? scheduleId,
          ...(active?.targetSessionId ? { targetSessionId: active.targetSessionId } : {}),
          count: deferral.count,
          firstAt: deferral.firstAt,
          ...(deferral.lastReason ? { lastReason: deferral.lastReason } : {}),
        };
      }),
    };
  }

  isPassive(): boolean {
    return this.passive;
  }

  isStopping(): boolean {
    return this.stopRequested;
  }

  hasFreeSlot(): boolean {
    return this.availableAdmissionSlots(false) > 0;
  }

  hasFreePrecheckSlot(): boolean {
    return this.availableAdmissionSlots(true) > 0;
  }

  private availableAdmissionSlots(precheckOnly: boolean): number {
    return Math.max(0, precheckOnly
      ? this.maxConcurrentPrechecks - this.countPrechecksInUse()
      : this.effectiveMaxConcurrentRuns() - this.countSlotsInUse());
  }

  private normalPrNextCheckAt(schedule: Schedule, now: number): number {
    return schedule.intervalMs !== undefined
      ? now + schedule.intervalMs
      : nextCronOrMonthlyFire(schedule.cronExpr, now, schedule.timezone);
  }

  async rearmDeferredPrSchedules(urls?: readonly string[]): Promise<number> {
    return this.runInBackground(() => this.rearmDeferredPrSchedulesDetached(urls));
  }

  private async rearmDeferredPrSchedulesDetached(urls?: readonly string[]): Promise<number> {
    if (this.passive || this.stopRequested || !this.started) return 0;
    const filter = urls && urls.length > 0 ? new Set(urls.map((u) => u.toLowerCase())) : null;
    for (const attempt of this.inflightAttempts.values()) {
      if (!filter) attempt.degradedPrUrls = true;
      else if (attempt.degradedPrUrls !== true) {
        attempt.degradedPrUrls ??= new Set();
        for (const url of filter) attempt.degradedPrUrls.add(url);
      }
    }
    const now = this.clock.now();
    const rearmAt = (schedule: Schedule): number | undefined => {
      if (schedule.status !== 'active' || !schedule.recurring || schedule.manual || schedule.nextFireAt === undefined) return undefined;
      const triggers = schedulePrTriggers(schedule);
      if (triggers.length === 0 || (filter && !triggers.some((trigger) => filter.has(trigger.url.toLowerCase())))) return undefined;
      const normalNextAt = this.normalPrNextCheckAt(schedule, now);
      const backlogPhaseAllowanceMs = Math.floor((schedule.intervalMs ?? 0) / 2);
      if (schedule.nextFireAt <= normalNextAt + Math.max(60_000, backlogPhaseAllowanceMs)) return undefined;
      return beforeDeadline(schedule, normalNextAt);
    };
    let rearmed = 0;
    for (const schedule of [...this.activeSchedules.values()]) {
      if (rearmAt(schedule) === undefined) continue;
      try {
        let didRearm = false;
        const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
          const nextFireAt = rearmAt(current);
          didRearm = nextFireAt !== undefined;
          return didRearm ? { nextFireAt } : {};
        });
        if (updated?.status === 'active') {
          this.activeSchedules.set(updated.id, updated);
          if (didRearm) {
            this.resetPersistentPrecheck(schedule.id);
            rearmed += 1;
          }
        }
      } catch (err) {
        this.logger?.warn?.('scheduler: failed to rearm deferred PR schedule on webhook degradation', {
          scheduleId: schedule.id,
          error: String(err),
        });
      }
    }
    if (rearmed > 0) {
      this.logger?.info?.('scheduler: rearmed deferred PR schedules after webhook degradation', {
        rearmed,
        urls: urls?.length ?? 'all',
      });
    }
    return rearmed;
  }

  getInflightCount(id: string): number {
    return this.inflightByschedule.get(id)?.size ?? 0;
  }

  listInflightRunIds(): string[] {
    return [...this.inflightControllers.keys()];
  }

  listInflightRunPolicies(): SchedulerInflightRunPolicy[] {
    return [...this.inflightControllers.keys()].map((runId) => ({
      runId,
      sessionId: this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId),
      silenced: this.silencedRuns.has(runId),
    }));
  }

  silenceRun(runId: string): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    this.silencedRuns.add(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.completionNotificationRequested = false;
    const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
    if (sessionId) this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
    return true;
  }

  notifyRun(runId: string, options?: { overrideProjectMute?: boolean }): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    const wasSilenced = this.silencedRuns.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt && options?.overrideProjectMute) attempt.completionNotificationRequested = true;
    if (wasSilenced) {
      const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
      if (sessionId) this.emitEvent({ type: 'notified', scheduleId, runId, sessionId });
    }
    return true;
  }

  isRunAbandoned(runId: string): boolean {
    return this.abandonedRuns.has(runId);
  }

  isRunSilenced(runId: string): boolean {
    return this.silencedRuns.has(runId);
  }

  isRunCompletionNotificationRequested(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.completionNotificationRequested === true;
  }

  isRunQuietFailure(runId: string): boolean {
    return this.quietFailedRuns.has(runId);
  }

  private runSweepSingleFlight(now: number): Promise<void> {
    const existing = this.inFlightSweep;
    if (existing && existing.generation >= this.listActiveGeneration) return Promise.resolve();
    if (
      existing &&
      !this.mayIssueStorageRequest(SWEEP_REQUEST_KEY)
    ) {
      return Promise.resolve();
    }
    const sweep = this.sweepStaleRunningRuns(now);
    this.inFlightSweep = { sweep, generation: this.listActiveGeneration };
    this.trackOutstandingRequest(SWEEP_REQUEST_KEY, sweep);
    const clear = () => {
      if (this.inFlightSweep?.sweep === sweep) this.inFlightSweep = undefined;
    };
    void sweep.then(clear, clear);
    return sweep;
  }

  private async sweepStaleRunningRuns(now: number): Promise<void> {
    if (now < this.sweepBlockedUntil) return;
    try {
      const affected = await this.storage.markRunningAsInterrupted(
        now - RUN_HEARTBEAT_STALE_MS,
        [...this.inflightControllers.keys()],
        { legacyStaleBefore: now - RUN_LEGACY_STALE_MS },
      );
      if (affected.length === 0) return;
      this.logger?.info?.(
        `scheduler: swept ${affected.length} stale running run(s) as interrupted`,
      );
      for (const scheduleId of new Set(affected)) {
        this.schedulesWithKnownCleanCheck.delete(scheduleId);
        await this.rescheduleAfterSweep(scheduleId, now);
        this.emitEvent({ type: 'changed', scheduleId });
      }
    } catch (err) {
      this.logger?.warn?.('scheduler: stale running-run sweep failed', err);
    }
  }

  private async rescheduleAfterSweep(scheduleId: string, now: number): Promise<void> {
    try {
      const schedule = await this.storage.get(scheduleId);
      if (!schedule || schedule.status !== 'active' || this.canManageAutomaticSchedule?.(schedule) === false) return;
      if (await this.expireSchedule(schedule, now)) return;
      if (schedule.nextFireAt !== undefined) return;
      if (await this.storage.hasRunningRuns(scheduleId)) return;
      if (await this.hasUnfinishedOnceClaim(schedule)) return;
      const next = computeNextFireAt(schedule, now);
      if (next === undefined) return;
      const updated = await this.storage.update(scheduleId, { nextFireAt: next });
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(scheduleId, updated);
      }
      this.logger?.info?.('scheduler: rescheduled orphaned claim after sweep', {
        scheduleId,
        nextFireAt: next,
      });
    } catch (err) {
      this.logger?.warn?.('scheduler: reschedule after sweep failed', { scheduleId, error: String(err) });
    }
  }

  private startHeartbeatLoopIfNeeded(): void {
    if (this.heartbeatHandle !== null) return;
    this.lastHeartbeatAt = this.clock.now();
    this.heartbeatHandle = this.createBackgroundInterval(() => {
      const runIds = [...this.inflightControllers.keys()];
      const now = this.clock.now();
      this.absorbSuspendGap(now);
      this.logLongRunningAttempts(now);
      this.enforceStallGuard(now);
      if (runIds.length > 0) {
        void this.storage.touchRunHeartbeats(runIds, now).catch((err) => {
          this.logger?.warn?.('scheduler: touchRunHeartbeats failed', err);
        });
      }
    }, RUN_HEARTBEAT_INTERVAL_MS);
    (this.heartbeatHandle as unknown as { unref?: () => void }).unref?.();
  }

  private stopHeartbeatLoopIfIdle(): void {
    if (
      this.inflightAttempts.size === 0 &&
      this.inflightControllers.size === 0 &&
      this.heartbeatHandle !== null
    ) {
      clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private transitionAttempt(
    attempt: InflightAttempt,
    next: ScheduleRunPhase,
    via: string,
  ): boolean {
    const from = attempt.phase;
    if (from === next) return false;
    if (!isLegalPhaseTransition(from, next)) {
      throw new Error(
        `scheduler: illegal attempt phase transition ${from} -> ${next} ` +
          `(via ${via}, runId=${attempt.runId}, scheduleId=${attempt.scheduleId})`,
      );
    }
    attempt.phase = next;
    if (next === 'finalizing' && attempt.finalizingSince === undefined) {
      attempt.finalizingSince = this.clock.now();
    }
    return true;
  }

  private reapAttemptResiduals(runId: string, scheduleId: string): void {
    const residuals: string[] = [];
    if (this.inflightControllers.delete(runId)) residuals.push('controller');
    const set = this.inflightByschedule.get(scheduleId);
    if (set?.delete(runId)) {
      residuals.push('scheduleIndex');
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
      residuals.push('sessionMap');
    }
    if (this.runIdToBoundSessionId.delete(runId)) residuals.push('boundSessionMap');
    if (this.silencedRuns.delete(runId)) residuals.push('silencedRuns');
    if (this.quietFailedRuns.delete(runId)) residuals.push('quietFailedRuns');
    if (residuals.length > 0) {
      this.logger?.warn?.(
        'scheduler: attempt exit found unreaped registrations (cleaned; a lifecycle path skipped its cleanup)',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId,
          residuals,
        },
      );
    }
  }

  private assertAttemptRegistryInvariants(): void {
    for (const runId of this.inflightControllers.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: controller without attempt (runId=${runId})`);
      }
    }
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      for (const runId of runIds) {
        if (!this.inflightAttempts.has(runId)) {
          throw new Error(
            `scheduler invariant violated: schedule index entry without attempt (runId=${runId}, scheduleId=${scheduleId})`,
          );
        }
      }
    }
    for (const runId of this.runIdToSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: session map entry without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.runIdToBoundSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(
          `scheduler invariant violated: bound-session map entry without attempt (runId=${runId})`,
        );
      }
    }
    for (const runId of this.silencedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: silenced mark without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.quietFailedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: quiet-failed mark without attempt (runId=${runId})`);
      }
    }
  }

  private beginInflightAttempt(
    input: Omit<SchedulerInflightRun, 'startedAt' | 'lastProgressAt'> & {
      precheckOnly?: boolean;
      bypassExecutionSlotGate?: boolean;
      scheduleAttributed?: boolean;
      targetSessionId?: string;
      workingDir?: string;
    },
  ): void {
    if (this.inflightAttempts.has(input.runId)) {
      throw new Error(`duplicate scheduler run id: ${input.runId}`);
    }
    const before = this.inflightAttempts.size;
    this.assertAttemptRegistryInvariants();
    const startedAt = this.clock.now();
    const attempt: InflightAttempt = { ...input, startedAt, lastProgressAt: startedAt };
    this.inflightAttempts.set(input.runId, attempt);
    this.startHeartbeatLoopIfNeeded();
    this.logger?.info?.('scheduler: in-flight run registered', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, attempt.startedAt),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
    });
    this.emitRuntimeState();
  }

  private updateInflightAttempt(
    runId: string,
    phase: ScheduleRunPhase,
    schedule?: Schedule,
    overrideTargetSessionId?: string,
  ): void {
    const current = this.inflightAttempts.get(runId);
    if (!current) return;
    this.transitionAttempt(current, phase, 'updateInflightAttempt');
    if (schedule) {
      current.scheduleName = schedule.name;
      current.executionMode = schedule.executionMode ?? 'agent';
      current.scheduleAttributed = true;
      current.targetSessionId = overrideTargetSessionId ?? schedule.targetSessionId;
      current.workingDir = schedule.workingDir;
    }
  }

  private finishInflightAttempt(runId: string): void {
    this.claimTeardownAbortedRunIds.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (!attempt) return;
    if (attempt.forceReleaseOwnsCleanup) {
      this.logger?.info?.('scheduler: deferring attempt cleanup to the in-progress force release', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: attempt.scheduleId,
      });
      return;
    }
    const before = this.inflightAttempts.size;
    this.inflightAttempts.delete(runId);
    this.reapAttemptResiduals(runId, attempt.scheduleId);
    const now = this.clock.now();
    this.logger?.info?.('scheduler: in-flight run released', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
    });
    this.stopHeartbeatLoopIfIdle();
    this.emitRuntimeState();
  }

  private syncWaitingSchedules(schedules: Schedule[]): void {
    const next = new Map<string, SchedulerWaitingSchedule>();
    const now = this.clock.now();
    for (const schedule of schedules) {
      next.set(schedule.id, {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        waitingSince: schedule.nextFireAt ?? now,
      });
    }
    const unchanged =
      next.size === this.waitingSchedules.size &&
      [...next].every(([id, value]) => {
        const previous = this.waitingSchedules.get(id);
        return (
          previous?.scheduleName === value.scheduleName &&
          previous.waitingSince === value.waitingSince
        );
      });
    if (unchanged) return;
    this.waitingSchedules.clear();
    for (const [id, value] of next) this.waitingSchedules.set(id, value);
    this.emitRuntimeState();
  }

  private logLongRunningAttempts(now: number): void {
    const due: InflightRunDiagnostic[] = [];
    for (const attempt of this.inflightAttempts.values()) {
      const durationMs = Math.max(0, now - attempt.startedAt);
      if (durationMs < LONG_RUNNING_DIAGNOSTIC_MS) continue;
      if (
        attempt.lastLongRunningLogAt !== undefined &&
        now - attempt.lastLongRunningLogAt < LONG_RUNNING_DIAGNOSTIC_MS
      ) {
        continue;
      }
      attempt.lastLongRunningLogAt = now;
      due.push(this.describeInflightRun(attempt, now));
    }
    if (due.length === 0) return;
    this.logger?.warn?.('scheduler: long-running in-flight runs detected', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      thresholdMs: LONG_RUNNING_DIAGNOSTIC_MS,
      runs: due,
    });
  }

  private describeInflightRun(
    attempt: SchedulerInflightRun,
    now: number,
  ): InflightRunDiagnostic {
    return {
      scheduleId: attempt.scheduleId,
      scheduleName: attempt.scheduleName,
      runId: attempt.runId,
      source: attempt.source,
      executionMode: attempt.executionMode,
      phase: attempt.phase,
      startedAt: attempt.startedAt,
      slotWaitMs: attempt.slotWaitMs,
      lastProgressAt: attempt.lastProgressAt,
      durationMs: Math.max(0, now - attempt.startedAt),
    };
  }

  private describeInflightRuns(now: number): InflightRunDiagnostic[] {
    return [...this.inflightAttempts.values()].map((attempt) =>
      this.describeInflightRun(attempt, now),
    );
  }

  private emitRuntimeState(): void {
    this.emitEvent({ type: 'runtime-state', snapshot: this.getRuntimeSnapshot() });
  }

  private wasStallAborted(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.stallAbortedAt !== undefined;
  }

  private wasRunAborted(schedule: Schedule, signal: AbortSignal, runError: string | undefined): boolean {
    if (signal.aborted) return true;
    if ((schedule.executionMode ?? 'agent') === 'script') return false;
    return runError !== undefined && /abort/i.test(runError);
  }

  private registerInflight(scheduleId: string, runId: string, controller: AbortController): void {
    this.inflightControllers.set(runId, controller);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.controllerRegistered = true;
    let set = this.inflightByschedule.get(scheduleId);
    if (!set) {
      set = new Set();
      this.inflightByschedule.set(scheduleId, set);
    }
    set.add(runId);
    this.startHeartbeatLoopIfNeeded();
  }

  private unregisterInflight(scheduleId: string, runId: string): void {
    this.inflightControllers.delete(runId);
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) {
        this.sessionIdToRunId.delete(sessionId);
      }
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.stopHeartbeatLoopIfIdle();
  }

  resolveInflightRunForSession(sessionId: string): string | undefined {
    return this.sessionIdToRunId.get(sessionId);
  }

  isActiveStandaloneRun(scheduleId: string, runId: string, sessionId: string): boolean {
    const attempt = this.inflightAttempts.get(runId);
    return attempt?.scheduleId === scheduleId && attempt.scheduleAttributed === true &&
      attempt.phase === 'running' && (attempt.targetSessionId === undefined || attempt.recoveredStandaloneSessionId === sessionId) &&
      this.inflightControllers.get(runId)?.signal.aborted === false &&
      this.runIdToBoundSessionId.get(runId) === sessionId &&
      this.sessionIdToRunId.get(sessionId) === runId && this.runIdToSessionId.get(runId) === sessionId;
  }

  private async abortInflightAndWait(scheduleId: string, exempt?: ReadonlySet<string>): Promise<void> {
    const set = this.inflightByschedule.get(scheduleId);

    const claimRunIds: string[] = [];
    for (const [runId, attempt] of this.inflightAttempts) {
      if (attempt.scheduleId !== scheduleId || exempt?.has(runId)) continue;
      if (set?.has(runId)) continue;
      claimRunIds.push(runId);
      this.claimTeardownAbortedRunIds.add(runId);
    }
    const runIds = Array.from(set ?? []).filter((runId) => !exempt?.has(runId));
    if (runIds.length === 0 && claimRunIds.length === 0) return;
    for (const runId of runIds) {
      this.inflightControllers.get(runId)?.abort();
    }
    const prewarming = [...this.inflightAttempts.values()].filter((attempt) =>
      attempt.scheduleId === scheduleId &&
      !attempt.controllerRegistered &&
      (attempt.phase === 'claiming' || attempt.phase === 'loading' || attempt.phase === 'persisting') &&
      !exempt?.has(attempt.runId) &&
      !claimRunIds.includes(attempt.runId),
    );
    const prewarmingRunIds = new Set(prewarming.map((attempt) => attempt.runId));
    for (const attempt of prewarming) {
      this.finishInflightAttempt(attempt.runId);
    }
    if (runIds.length === 0 && prewarmingRunIds.size === 0 && claimRunIds.length === 0) return;
    const pendingCount = (): number => {
      let n = 0;
      const current = this.inflightByschedule.get(scheduleId);
      if (current) {
        for (const runId of current) {
          if (!exempt?.has(runId)) n += 1;
        }
      }
      for (const runId of prewarmingRunIds) {
        if (this.attemptSettlements.has(runId)) n += 1;
      }
      for (const runId of claimRunIds) {
        if (this.inflightAttempts.has(runId)) n += 1;
      }
      return n;
    };
    const remaining = await this.waitForRunSettlement(pendingCount);
    if (remaining > 0) {
      this.logger?.warn?.(
        `scheduler: abortInflightAndWait timed out, ${remaining} run(s) still in-flight for schedule ${scheduleId}`,
      );
    }
  }

  private async waitForRunSettlement(pendingCount: () => number): Promise<number> {
    const deadline = this.clock.now() + 5000;
    const wallDeadline = Date.now() + 5000;
    while (pendingCount() > 0 && this.clock.now() < deadline && Date.now() < wallDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return pendingCount();
  }

  on(event: 'fired', listener: (e: Extract<SchedulerEvent, { type: 'fired' }>) => void): this;
  on(event: 'completed', listener: (e: Extract<SchedulerEvent, { type: 'completed' }>) => void): this;
  on(event: 'failed', listener: (e: Extract<SchedulerEvent, { type: 'failed' }>) => void): this;
  on(event: 'silenced', listener: (e: Extract<SchedulerEvent, { type: 'silenced' }>) => void): this;
  on(event: 'notified', listener: (e: Extract<SchedulerEvent, { type: 'notified' }>) => void): this;
  on(event: 'deferred', listener: (e: Extract<SchedulerEvent, { type: 'deferred' }>) => void): this;
  on(event: 'skipped', listener: (e: Extract<SchedulerEvent, { type: 'skipped' }>) => void): this;
  on(event: 'session-bound', listener: (e: Extract<SchedulerEvent, { type: 'session-bound' }>) => void): this;
  on(event: 'changed', listener: (
    event: Extract<SchedulerEvent, { type: 'changed' }>, projectDirs?: readonly string[],
  ) => void): this;
  on(event: 'runtime-state', listener: (e: Extract<SchedulerEvent, { type: 'runtime-state' }>) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  private emitScheduleChanged(id: string, ...snapshots: (Schedule | null | undefined)[]): void {
    const event = { type: 'changed' as const, scheduleId: id };
    const dirs = new Set<string>();
    for (const row of snapshots) {
      if (row?.source === 'project' && row.workingDir) dirs.add(row.workingDir);
    }
    if (dirs.size) this.runInBackground(() => this.emit(event.type, event, [...dirs]));
    else this.emitEvent(event);
  }

  private emitEvent(e: SchedulerEvent): void {
    this.runInBackground(() => this.emit(e.type, e));
  }

  private resolveTerminalSessionId(
    runId: string,
    resultSessionId?: string,
    targetSessionId?: string,
  ): string | undefined {
    return (
      resultSessionId ||
      this.runIdToSessionId.get(runId) ||
      this.runIdToBoundSessionId.get(runId) ||
      targetSessionId ||
      undefined
    );
  }

  private emitFailed(
    scheduleId: string,
    runId: string,
    error: string,
    sessionId?: string,
    silenced?: boolean,
  ): void {
    this.schedulesWithKnownCleanCheck.delete(scheduleId);
    this.emitEvent({
      type: 'failed',
      scheduleId,
      runId,
      error,
      ...(sessionId ? { sessionId } : {}),
      ...(silenced ? { silenced: true } : {}),
    });
  }

  private findInflightScheduleId(runId: string): string | undefined {
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      if (runIds.has(runId)) return scheduleId;
    }
    return undefined;
  }

  private buildCreateChildRun(scheduleId: string, firedAt: number): (input: ChildRunInput) => Promise<string> {
    return async (input: ChildRunInput) => {
      const childRunId = this.generateId();
      const childRun: ScheduleRun = {
        id: childRunId,
        scheduleId,
        sessionId: input.sessionId,
        firedAt,
        finishedAt: this.clock.now(),
        status: input.status,
        costAttribution: input.status === 'skipped' ? 'zero' : 'unavailable',
        resultText: input.resultText,
        errorMsg: input.errorMsg,
      };
      await this.storage.insertRun(childRun);
      if (input.sessionId) {
        this.emitEvent({ type: 'session-bound', scheduleId, runId: childRunId, sessionId: input.sessionId });
      }
      this.emitEvent({ type: 'completed', scheduleId, runId: childRunId, sessionId: input.sessionId ?? '' });
      return childRunId;
    };
  }

  private buildOnSessionBound(scheduleId: string, runId: string): (sessionId: string) => Promise<void> {
    return async (sessionId: string) => {
      if (!sessionId) return;
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      try {
        this.runIdToBoundSessionId.set(runId, sessionId);
        await this.storage.updateRun(runId, { sessionId });
        this.emitEvent({ type: 'session-bound', scheduleId, runId, sessionId });
        if (this.silencedRuns.has(runId)) {
          this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
        }
      } catch (err) {
        this.logger?.warn?.('updateRun(sessionId) failed', err);
      }
    };
  }

  private currentPersistentPrecheckGeneration(scheduleId: string): number {
    return this.persistentPrecheck.get(scheduleId)?.generation ?? 0;
  }

  private resetPersistentPrecheck(scheduleId: string, options?: { deleteEntry?: boolean }): boolean {
    const prev = this.persistentPrecheck.get(scheduleId);
    const hadBackoff = prev?.state?.backoffUntil !== undefined;
    if (options?.deleteEntry) {
      this.persistentPrecheck.delete(scheduleId);
    } else {
      this.persistentPrecheck.set(scheduleId, { generation: (prev?.generation ?? 0) + 1 });
    }
    return hadBackoff;
  }

  private async ownsPersistedPersistentBackoff(
    scheduleId: string,
    expectedNextFireAt: number,
    excludeRunId?: string,
  ): Promise<boolean> {
    try {
      if (this.storage.ownsPersistedPersistentBackoff) {
        return await this.storage.ownsPersistedPersistentBackoff(
          scheduleId,
          expectedNextFireAt,
          excludeRunId,
        );
      }
      const runs = await this.storage.listRuns(scheduleId, Number.MAX_SAFE_INTEGER);
      for (const run of runs) {
        if (excludeRunId && run.id === excludeRunId) continue;
        const hook = run.preRunHookResult;
        if (!hook || hook.automationHost?.hostOnly === true) continue;
        if (hook.persistentBackoffUntil === expectedNextFireAt) return true;
        if (hook.decision === 'run' || hook.decision === 'skip') return false;
        if (hook.persistentBackoffUntil !== undefined) return false;
      }
      return false;
    } catch {
      return false;
    }
  }

  private buildOnPreRunHookCompleted(
    scheduleId: string,
    runId: string,
    firedAt: number,
    source: ScheduleFireSource,
    resetGenAtStart: number,
    onResult?: (
      result: PreRunHookRunResult,
      meta: {
        persistedResult: PreRunHookRunResult;
        persistentBackoffMs?: number;
        persistentFailureCategory?: PersistentPrecheckFailureCategory;
      },
    ) => void,
  ): (result: PreRunHookRunResult) => Promise<PreRunHookCompletionOutcome> {
    let nonHostOutcomeRecorded = false;
    return async (result: PreRunHookRunResult) => {
      let quietFailure = false;
      if (isTransientPrecheckHookFailure(result)) {
        try {
          const outage = this.storage.getTransientPrecheckOutageState
            ? await this.storage.getTransientPrecheckOutageState(scheduleId, runId)
            : { firstUnrecoveredFiredAt: null, lastEscalatedFiredAt: null };
          quietFailure = !shouldEscalateTransientPrecheckFailure(outage, firedAt);
        } catch (err) {
          this.logger?.warn?.('lookup transient precheck outage state failed', {
            scheduleId,
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (quietFailure && !this.inflightAttempts.has(runId)) {
        quietFailure = false;
      }
      let persistentBackoffMs: number | undefined;
      let consecutivePersistentFailures: number | undefined;
      let persistentFailureCategory: PersistentPrecheckFailureCategory | undefined;
      if (result.automationHost?.hostOnly !== true && !nonHostOutcomeRecorded) {
        nonHostOutcomeRecorded = true;
        if (this.currentPersistentPrecheckGeneration(scheduleId) === resetGenAtStart) {
          if (result.decision === 'run' || result.decision === 'skip') {
            this.persistentPrecheck.set(scheduleId, { generation: resetGenAtStart });
          } else if (result.decision === 'block') {
            const category = classifyPersistentPrecheckHookFailure(result);
            if (!category) {
              if (result.status !== 'aborted' && !result.aborted) {
                this.persistentPrecheck.set(scheduleId, { generation: resetGenAtStart });
              }
            } else if (source === 'automatic') {
              const prevState = this.persistentPrecheck.get(scheduleId)?.state;
              const sameCategory = prevState?.category === category;
              const count = sameCategory ? prevState.count + 1 : 1;
              const firstAt = sameCategory ? prevState.firstAt : firedAt;
              const backoffMs = computePersistentPrecheckBackoffMs(count, MAX_NEXT_CHECK_AHEAD_MS);
              this.persistentPrecheck.set(scheduleId, {
                generation: resetGenAtStart,
                state: { category, count, firstAt },
              });
              if (backoffMs !== undefined) {
                persistentBackoffMs = backoffMs;
                consecutivePersistentFailures = count;
                persistentFailureCategory = category;
                this.logger?.warn?.('scheduler: backing off schedule after consecutive persistent pre-run hook failures', {
                  scheduleId,
                  runId,
                  category,
                  consecutiveFailures: count,
                  failingForMs: Math.max(0, this.clock.now() - firstAt),
                  backoffMs,
                });
              }
            }
          }
        }
      }
      let precheckFailures: number | undefined;
      if (result.decision === 'block' && result.precheckContext && this.storage.previousPrecheckFailures) {
        try {
          const previous = await this.storage.previousPrecheckFailures(scheduleId, firedAt);
          if (previous !== undefined) {
            precheckFailures = previous + 1;
            result = { ...result, precheckContext: { ...result.precheckContext, failures: precheckFailures } };
          }
        } catch {
          precheckFailures = undefined;
        }
      }
      const persistedResult: PreRunHookRunResult = quietFailure
        ? { ...result, transientQuiet: true }
        : result;
      onResult?.(result, {
        persistedResult,
        persistentBackoffMs,
        persistentFailureCategory,
      });
      if (quietFailure) {
        this.quietFailedRuns.add(runId);
      }
      try {
        await this.storage.updateRun(runId, { preRunHookResult: persistedResult });
      } catch (err) {
        this.logger?.warn?.('persist pre-run hook result failed', {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        quietFailure,
        ...(precheckFailures !== undefined && { precheckFailures }),
        ...(persistentBackoffMs !== undefined
          ? {
              persistentBackoffMs,
              consecutivePersistentFailures,
              persistentFailureCategory,
            }
          : {}),
      };
    };
  }

  private buildOnTurnActive(runId: string): (sessionId: string) => void {
    return (sessionId: string) => {
      if (!sessionId) return;
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      this.sessionIdToRunId.set(sessionId, runId);
      this.runIdToSessionId.set(runId, sessionId);
    };
  }

  private buildOnQueueWaitStart(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      if (!this.transitionAttempt(attempt, 'queued', 'onQueueWaitStart')) return;
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: in-flight run entered pure queue wait (slot released)', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      });
      this.emitRuntimeState();
    };
  }

  private buildEndQueueWait(runId: string): (reclaimSlot: boolean) => boolean {
    return (reclaimSlot: boolean) => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt) return true;
      if (attempt.phase !== 'queued') return true;
      if (!reclaimSlot) {
        this.transitionAttempt(attempt, 'cancelling', 'endQueueWait');
        attempt.lastProgressAt = this.clock.now();
        this.emitRuntimeState();
        return true;
      }
      if (!this.hasFreeSlot()) {
        this.logger?.info?.('scheduler: queued run cannot reclaim a slot, caller must stand down', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId: attempt.scheduleId,
          slotsInUse: this.countSlotsInUse(),
          maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
        });
        return false;
      }
      this.transitionAttempt(attempt, 'running', 'endQueueWait-reclaim');
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: queued run reclaimed a slot', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      });
      this.emitRuntimeState();
      return true;
    };
  }

  private hasInflightAttemptForSchedule(id: string): boolean {
    if (this.inflightByschedule.has(id)) return true;
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.scheduleId === id) return true;
    }
    return false;
  }

  private usesPrecheckPool(schedule: Pick<Schedule, 'preRunHook'>): boolean {
    return Boolean(schedule.preRunHook?.command?.trim());
  }

  private effectiveMaxConcurrentRuns(): number {
    if (this.getMaxConcurrentRuns) {
      try {
        const dynamic = this.getMaxConcurrentRuns();
        if (typeof dynamic === 'number' && Number.isFinite(dynamic) && dynamic >= 1) {
          return Math.floor(dynamic);
        }
      } catch {
        return this.maxConcurrentRuns;
      }
    }
    return this.maxConcurrentRuns;
  }

  private tryPromotePrecheckToRunning(runId: string): boolean {
    const attempt = this.inflightAttempts.get(runId);
    if (!attempt) return true;
    if (attempt.phase !== 'precheck' && !attempt.precheckOnly) return true;
    if (attempt.phase === 'cancelling' || attempt.phase === 'finalizing') return false;
    if (!attempt.bypassExecutionSlotGate && !this.hasFreeSlot()) {
      if (attempt.phase === 'precheck') {
        this.transitionAttempt(attempt, 'cancelling', 'acquireExecutionSlot-full');
      }
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: precheck passed but Agent execution slots full; deferring run', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: attempt.scheduleId,
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      });
      this.emitRuntimeState();
      return false;
    }
    attempt.precheckOnly = false;
    this.transitionAttempt(attempt, 'running', 'acquireExecutionSlot');
    attempt.lastProgressAt = this.clock.now();
    this.emitRuntimeState();
    return true;
  }

  private buildAcquireExecutionSlot(runId: string): () => boolean {
    return () => this.tryPromotePrecheckToRunning(runId);
  }

  private maybePruneExpiredSchedules(now: number): void {
    const prune = this.storage.pruneExpiredSchedules;
    if (!prune || this.passive || !this.started || this.stopRequested || now < this.nextExpiredPruneAt) return;
    const generation = this.lifecycleGeneration;
    this.nextExpiredPruneAt = Infinity;
    const exclude = new Set(this.scheduleMutationTails.keys());
    for (const attempt of this.inflightAttempts.values()) exclude.add(attempt.scheduleId);
    const cutoff = now - EXPIRED_SCHEDULE_RETENTION_MS;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    this.expiredPruneBarrier = barrier;
    void this.runInBackground(async () => {
      let delay = HISTORY_PRUNE_INTERVAL_MS;
      try {
        this.assertMutationAdmitted?.();
        const ids = await prune.call(this.storage, cutoff, EXPIRED_SCHEDULE_BATCH_SIZE, [...exclude]);
        if (ids.length >= EXPIRED_SCHEDULE_BATCH_SIZE) delay = 60_000;
        for (const id of ids) {
          if (generation !== this.lifecycleGeneration || this.stopRequested) break;
          this.forgetDeletedSchedule(id);
        }
      } catch (error) {
        this.logger?.warn?.('scheduler: expired schedule cleanup failed', {
          reason: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        if (generation === this.lifecycleGeneration) this.nextExpiredPruneAt = this.clock.now() + delay;
        if (this.expiredPruneBarrier === barrier) this.expiredPruneBarrier = undefined;
        releaseBarrier();
      }
    });
  }

  private maybePruneOldSkippedRuns(now: number): void {
    const prune = this.storage.pruneOldSkippedRuns;
    if (!prune || this.inFlightSkippedPrune) return;
    if (now - this.lastSkippedPruneAt < HISTORY_PRUNE_INTERVAL_MS) return;
    this.lastSkippedPruneAt = now;
    this.inFlightSkippedPrune = true;
    void prune.call(this.storage, now - SKIPPED_RUN_RETENTION_MS, SKIPPED_RUN_KEEP_PER_SCHEDULE)
      .then((deleted) => {
        if (deleted > 0) {
          this.logger?.info?.('scheduler: pruned old skipped runs', {
            schedulerInstanceId: this.schedulerInstanceId,
            deleted,
            retentionMs: SKIPPED_RUN_RETENTION_MS,
          });
        }
      })
      .catch((err) => {
        this.logger?.warn?.('scheduler: pruneOldSkippedRuns failed (non-fatal)', {
          error: String(err),
        });
      })
      .finally(() => {
        this.inFlightSkippedPrune = false;
      });
  }

  private buildOnProgress(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt) return;
      attempt.lastProgressAt = this.clock.now();
    };
  }

  private buildOnRunnerNotified(runId: string): (kind: 'success' | 'failure') => void {
    return (kind) => {
      if (kind !== 'failure') return;
      const attempt = this.inflightAttempts.get(runId);
      if (attempt) attempt.runnerNotifiedFailure = true;
    };
  }

  private needsForcedFailureNotification(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.runnerNotifiedFailure !== true;
  }

  private absorbSuspendGap(now: number): void {
    const last = this.lastHeartbeatAt;
    this.lastHeartbeatAt = now;
    if (last === 0) return;
    if (this.suspendGapMs <= 0) return;
    const gap = now - last - RUN_HEARTBEAT_INTERVAL_MS;
    if (gap <= this.suspendGapMs) return;
    for (const attempt of this.inflightAttempts.values()) {
      attempt.lastProgressAt += gap;
      if (attempt.stallAbortedAt !== undefined) attempt.stallAbortedAt += gap;
      if (attempt.finalizingSince !== undefined) attempt.finalizingSince += gap;
      if (attempt.storageStallLoggedAt !== undefined) attempt.storageStallLoggedAt += gap;
      if (attempt.lastLongRunningLogAt !== undefined) attempt.lastLongRunningLogAt += gap;
      attempt.startedAt += gap;
    }
    const suspended = this.didSystemSuspendSince?.(last);
    const cause = suspended === false ? 'event-loop-stall' : suspended === true ? 'system-suspend' : 'unobserved';
    const meta = {
      stage: 'stall-accounting',
      reason: cause,
    };
    if (cause === 'event-loop-stall') {
      this.logger?.warn?.('scheduler: absorbed event-loop stall gap into stall accounting', meta);
    } else if (cause === 'system-suspend') {
      this.logger?.info?.('scheduler: absorbed system-suspend gap into stall accounting', meta);
    } else {
      this.logger?.info?.('scheduler: absorbed unobserved gap into stall accounting', meta);
    }
  }

  private countSlotsInUse(): number {
    let n = 0;
    for (const attempt of this.inflightAttempts.values()) {
      if (
        attempt.phase !== 'queued' &&
        attempt.phase !== 'cancelling' &&
        attempt.phase !== 'precheck' &&
        !(attempt.phase === 'loading' && attempt.bypassExecutionSlotGate) &&
        !attempt.precheckOnly
      ) {
        n += 1;
      }
    }
    return n;
  }

  private countPrechecksInUse(): number {
    let n = 0;
    for (const attempt of this.inflightAttempts.values()) {
      if (
        attempt.phase === 'precheck' ||
        (attempt.precheckOnly && attempt.phase !== 'cancelling' && attempt.phase !== 'finalizing')
      ) {
        n += 1;
      }
    }
    return n;
  }

  private enforceStallGuard(now: number): void {
    if (this.runStallMs <= 0) return;
    for (const attempt of [...this.inflightAttempts.values()]) {
      if (attempt.phase === 'queued') continue;
      if ((attempt.executionMode ?? 'agent') === 'script') continue;
      if (!attempt.controllerRegistered || attempt.phase === 'finalizing') {
        const wedgedSince =
          attempt.phase === 'finalizing'
            ? attempt.finalizingSince ?? attempt.lastProgressAt
            : attempt.lastProgressAt;
        if (now - wedgedSince < this.runStallMs) continue;
        this.logStorageStall(attempt, now, now - wedgedSince);
        continue;
      }
      if (attempt.stallAbortedAt === undefined) {
        if (now - attempt.lastProgressAt < this.runStallMs) continue;
        attempt.stallAbortedAt = now;
        this.logger?.warn?.('scheduler: run stalled with no progress, aborting', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          ...this.describeInflightRun(attempt, now),
          noProgressMs: now - attempt.lastProgressAt,
          runStallMs: this.runStallMs,
        });
        try {
          this.inflightControllers.get(attempt.runId)?.abort();
        } catch (err) {
          this.logger?.warn?.('scheduler: stall abort threw', err);
        }
        continue;
      }
      if (now - attempt.stallAbortedAt < this.runStallAbortGraceMs) continue;
      void this.forceReleaseStalledRun(attempt, now).catch((err) => {
        this.logger?.error?.('scheduler: forceReleaseStalledRun threw', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId: attempt.runId,
          scheduleId: attempt.scheduleId,
          error: String(err),
        });
      });
    }
  }

  private logStorageStall(attempt: InflightAttempt, now: number, wedgedMs: number): void {
    const last = attempt.storageStallLoggedAt;
    if (last !== undefined && now - last < this.runStallMs) return;
    attempt.storageStallLoggedAt = now;
    this.logger?.error?.(
      attempt.controllerRegistered
        ? 'scheduler: run stalled while persisting its terminal state — storage await appears wedged'
        : 'scheduler: run stalled before its abort controller was registered — storage await appears wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, now),
        wedgedMs,
        runStallMs: this.runStallMs,
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
      },
    );
  }

  private async forceReleaseStalledRun(attempt: InflightAttempt, now: number): Promise<void> {
    const { runId, scheduleId } = attempt;
    if (!this.inflightControllers.has(runId)) return;
    this.abandonedRuns.add(runId);
    this.inflightControllers.delete(runId);
    this.transitionAttempt(attempt, 'finalizing', 'force-release');
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.resolveTerminalSessionId(
      runId,
      undefined,
      this.activeSchedules.get(scheduleId)?.targetSessionId,
    );
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);
    this.consecutiveDeferrals.delete(scheduleId);
    this.resetPersistentPrecheck(scheduleId);
    const noProgressMs = now - attempt.lastProgressAt;
    this.logger?.error?.('scheduler: force-releasing stalled run slot (runner never settled)', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      noProgressMs,
      abortGraceMs: this.runStallAbortGraceMs,
      slotsInUse: this.countSlotsInUse(),
      slotReleasePending: true,
      maxConcurrentRuns: this.effectiveMaxConcurrentRuns(),
    });
    this.emitRuntimeState();
    attempt.forceReleaseOwnsCleanup = true;
    try {
      await this.finishForceReleasedRun(attempt, now, noProgressMs, sessionId);
    } finally {
      attempt.forceReleaseOwnsCleanup = false;
      this.finishInflightAttempt(runId);
    }
  }

  private async finishForceReleasedRun(
    attempt: InflightAttempt,
    now: number,
    noProgressMs: number,
    sessionId?: string,
  ): Promise<void> {
    const { runId, scheduleId } = attempt;
    const errorMsg =
      `run stalled: no progress for ${Math.round(noProgressMs / 60_000)}min ` +
      `and did not stop within ${Math.round(this.runStallAbortGraceMs / 1000)}s of abort`;
    let persisted = false;
    try {
      persisted = (await this.storage.updateRun(runId, {
        status: 'failed',
        finishedAt: now,
        errorMsg,
        ...(sessionId ? { sessionId } : {}),
      })) !== null;
    } catch (err) {
      this.logger?.warn?.('scheduler: stalled run updateRun failed', { runId, error: String(err) });
    }
    if (!persisted) {
      this.logger?.error?.(
        'scheduler: stalled run terminal state not persisted; leaving row to the stale-run sweep',
        { schedulerInstanceId: this.schedulerInstanceId, processId: this.processId, runId, scheduleId },
      );
      await this.replanAfterStalledClaim(attempt, now);
      this.emitEvent({ type: 'changed', scheduleId });
      if (this.needsForcedFailureNotification(runId)) {
        void this.notifyForcedFailure(scheduleId, runId, errorMsg);
      }
      return;
    }
    this.emitFailed(scheduleId, runId, errorMsg, sessionId);
    if (this.needsForcedFailureNotification(runId)) {
      void this.notifyForcedFailure(scheduleId, runId, errorMsg);
    }
    await this.replanAfterStalledClaim(attempt, now);
    this.emitEvent({ type: 'changed', scheduleId });
  }

  private async replanAfterStalledClaim(plan: StalledClaimPlan, now: number): Promise<void> {
    const { scheduleId } = plan;
    const attempt: ReplanAttempt = {
      ...plan,
      issueSeq: (this.replanIssueSeq += 1),
      generation: this.listActiveGeneration,
    };
    this.replanLatestIssue.set(scheduleId, attempt.issueSeq);
    try {
      const settled = await this.applyStalledClaimReplan(attempt, now);
      if (this.isSupersededReplanAttempt(scheduleId, attempt)) return;
      if (settled && attempt.generation === this.listActiveGeneration) {
        this.pendingReplans.delete(scheduleId);
        return;
      }
      this.pendingReplans.set(scheduleId, {
        scheduleId,
        runId: attempt.runId,
        startedAt: attempt.startedAt,
        source: attempt.source,
      });
    } catch (err) {
      if (!this.isSupersededReplanAttempt(scheduleId, attempt)) {
        this.pendingReplans.set(scheduleId, {
          scheduleId,
          runId: attempt.runId,
          startedAt: attempt.startedAt,
          source: attempt.source,
        });
      }
      this.logger?.warn?.('scheduler: replan after stalled run failed — queued for retry', {
        scheduleId,
        runId: attempt.runId,
        error: String(err),
      });
    }
  }

  private isSupersededReplanAttempt(scheduleId: string, attempt: ReplanAttempt): boolean {
    const tracked = this.pendingReplans.get(scheduleId);
    if (tracked && tracked.startedAt > attempt.startedAt) return true;
    const latest = this.replanLatestIssue.get(scheduleId);
    return latest !== undefined && latest > attempt.issueSeq;
  }

  private isRetiredReplanWrite(scheduleId: string, row: Schedule | undefined): boolean {
    if (!row || row.nextFireAt === undefined) return false;
    const receipt = this.replanWriteReceipts
      .get(scheduleId)
      ?.find((r) => r.identity === replanWriteIdentity(row));
    if (!receipt) return false;
    const latest = this.replanLatestIssue.get(scheduleId);
    const superseded = latest !== undefined && receipt.issueSeq < latest;
    const olderGeneration = receipt.generation < this.listActiveGeneration;
    return superseded || olderGeneration;
  }

  private recordReplanWrite(
    scheduleId: string,
    value: number,
    issueSeq: number,
    base: Schedule,
  ): ReplanWriteReceipt {
    const receipts = this.replanWriteReceipts.get(scheduleId) ?? [];
    const receipt: ReplanWriteReceipt = {
      value,
      issueSeq,
      generation: this.listActiveGeneration,
      identity: replanWriteIdentity({ ...base, nextFireAt: value }),
    };
    receipts.push(receipt);
    this.replanWriteReceipts.set(scheduleId, receipts);
    return receipt;
  }

  private refreshReplanWriteReceipt(
    scheduleId: string,
    receipt: ReplanWriteReceipt,
    persisted: Schedule,
  ): void {
    if (!this.replanWriteReceipts.get(scheduleId)?.includes(receipt)) return;
    receipt.identity = replanWriteIdentity(persisted);
  }

  private dropReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => !(r.value === value && r.issueSeq === issueSeq));
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  private settleReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => r.issueSeq >= issueSeq);
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  private invalidateReplanWriteReceipts(scheduleId: string): void {
    if (this.replanWriteReceipts.delete(scheduleId)) {
      this.logger?.info?.('scheduler: invalidated replan write receipts after a scheduling edit', {
        scheduleId,
      });
    }
  }

  private async applyStalledClaimReplan(attempt: ReplanAttempt, now: number): Promise<boolean> {
    const { scheduleId } = attempt;
    if (attempt.source !== 'automatic') {
      this.logger?.info?.('scheduler: skipping replan for stalled non-automatic run', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        runId: attempt.runId,
        source: attempt.source,
      });
      return true;
    }
    {
      const generation = this.listActiveGeneration;
      const current = await this.replanStorage.get(scheduleId);
      if (!current) return true;
      if (current.status !== 'active') return true;
      if (await this.expireSchedule(current, now, undefined, this.replanStorage)) return true;
      if (this.listActiveGeneration !== generation) {
        this.logger?.info?.('scheduler: retired replan skipped before writing', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId,
          runId: attempt.runId,
        });
        return false;
      }
      const retiredWrite = this.isRetiredReplanWrite(scheduleId, current);
      if (current.nextFireAt !== undefined && !retiredWrite) return true;
      if (!current.recurring && !current.manual) {
        const updated = await this.expireStalledOneShot(scheduleId, current, attempt, now);
        if (updated) return true;
        const fresh = await this.replanStorage.get(scheduleId);
        if (
          fresh &&
          fresh.status === 'active' &&
          fresh.recurring &&
          !fresh.manual &&
          fresh.nextFireAt === undefined
        ) {
          const settled = await this.replanRecurringSchedule(scheduleId, fresh, attempt, now);
          return settled;
        }
        return true;
      }
      const settled = await this.replanRecurringSchedule(scheduleId, current, attempt, now);
      return settled;
    }
  }

  private async expireStalledOneShot(
    scheduleId: string,
    row: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<Schedule | null> {
    const updated = await this.replanStorage.update(scheduleId, {
      lastFiredAt: attempt.startedAt,
      lastFinishedAt: now,
      status: 'expired',
      nextFireAt: undefined,
    }, row);
    if (updated?.status === 'expired') {
      this.activeSchedules.delete(scheduleId);
      this.retireProcesses(updated);
    }
    this.logger?.info?.('scheduler: expired one-shot schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      persisted: updated !== null,
    });
    return updated;
  }

  private writeReplanNextFireAt(
    scheduleId: string,
    fresh: Schedule,
    freshNext: number,
    attempt: ReplanAttempt,
  ): Promise<Schedule | null> {
    const write = this.replanStorage.update(scheduleId, { nextFireAt: freshNext }, fresh, 'replan');
    const receipt = this.recordReplanWrite(scheduleId, freshNext, attempt.issueSeq, fresh);
    void write.then(
      (row) => {
        if (row) {
          this.refreshReplanWriteReceipt(scheduleId, receipt, row);
          this.settleReplanWrite(scheduleId, freshNext, attempt.issueSeq);
        } else this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq);
      },
      () => this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq),
    );
    return write;
  }

  private async replanRecurringSchedule(
    scheduleId: string,
    current: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<boolean> {
    const next = computeNextFireAt(current, now, { ignorePersistedNextFireAt: true });
    if (next === undefined) return true;
    const write = this.writeReplanNextFireAt(scheduleId, current, next, attempt);
    let updated = await write;
    if (!updated) {
      const fresh = await this.replanStorage.get(scheduleId);
      if (
        fresh &&
        fresh.status === 'active' &&
        this.isRetiredReplanWrite(scheduleId, fresh)
      ) {
        const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
        if (freshNext !== undefined) {
          updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
          if (!updated) return false;
        }
      } else if (
        fresh &&
        fresh.status === 'active' &&
        !fresh.manual &&
        fresh.nextFireAt === undefined
      ) {
        if (fresh.recurring) {
          const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
          if (freshNext !== undefined) {
            updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
            if (!updated) return false;
          }
        } else {
          const expired = await this.expireStalledOneShot(scheduleId, fresh, attempt, now);
          return expired !== null;
        }
      }
    }
    if (updated && updated.status === 'active') {
      this.activeSchedules.set(scheduleId, updated);
    }
    this.logger?.info?.('scheduler: replanned schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      nextFireAt: next,
      persisted: updated !== null,
    });
    return true;
  }

  private async retryPendingReplans(now: number): Promise<void> {
    if (this.pendingReplans.size === 0) return;
    for (const pending of [...this.pendingReplans.values()]) {
      const inFlight = this.inFlightReplans.get(pending.scheduleId);
      if (
        inFlight &&
        inFlight.startedAt >= pending.startedAt &&
        inFlight.generation >= this.listActiveGeneration
      ) continue;
      if (!this.mayIssueStorageRequest(replanKey(pending.scheduleId))) {
        continue;
      }
      const attempt = this.replanAfterStalledClaim(pending, now);
      this.inFlightReplans.set(pending.scheduleId, {
        startedAt: pending.startedAt,
        attempt,
        generation: this.listActiveGeneration,
      });
      this.trackOutstandingRequest(replanKey(pending.scheduleId), attempt);
      try {
        await attempt;
      } finally {
        const tracked = this.inFlightReplans.get(pending.scheduleId);
        if (tracked && tracked.attempt === attempt) {
          this.inFlightReplans.delete(pending.scheduleId);
        }
      }
    }
  }

  private describeStallAbort(runError: string | undefined): string {
    const base =
      `run aborted by stall guard: no progress for over ` +
      `${Math.round(this.runStallMs / 60_000)}min`;
    return runError ? `${base} (${runError})` : base;
  }

  private async handlePermissionBlockCircuitBreaker(
    schedule: Schedule,
    runId: string,
    updated: Schedule | null,
    permissionBlocked: { count: number; tools: string[] } | undefined,
  ): Promise<boolean> {
    if (!permissionBlocked || permissionBlocked.count <= 0) {
      this.consecutivePermissionBlocks.delete(schedule.id);
      return false;
    }
    const prev = this.consecutivePermissionBlocks.get(schedule.id);
    const count = (prev?.count ?? 0) + 1;
    const tools = [...new Set([...(prev?.tools ?? []), ...permissionBlocked.tools])].slice(0, 6);
    this.consecutivePermissionBlocks.set(schedule.id, { count, tools });
    if (count < MAX_CONSECUTIVE_PERMISSION_BLOCKS) {
      return false;
    }
    if (updated?.status !== 'active') {
      this.consecutivePermissionBlocks.delete(schedule.id);
      return false;
    }
    let paused = false;
    try {
      await this.serializeScheduleMutation(schedule.id, async () => {
        const latest = await this.storage.get(schedule.id);
        if (latest?.status !== 'active') return;
        await this.persistPaused(schedule.id);
        paused = true;
      });
    } catch (err) {
      this.logger?.warn?.('scheduler: failed to auto-pause permission-blocked schedule', {
        scheduleId: schedule.id,
        runId,
        error: String(err),
      });
      return false;
    }
    if (!paused) return false;
    const toolSummary = tools.length > 0 ? ` (${tools.join(', ')})` : '';
    const reason = `Auto-paused after ${count} consecutive runs blocked by unattended permission approval${toolSummary}. Switch the task to Auto-review or approve the tool, then resume the schedule.`;
    this.logger?.warn?.('scheduler: auto-paused schedule after consecutive unattended permission blocks', {
      scheduleId: schedule.id,
      runId,
      consecutivePermissionBlocks: count,
      tools,
    });
    void this.notifyForcedFailure(schedule.id, runId, reason, { autoPaused: true, permissionBlocks: { count, tools } });
    return true;
  }

  private unsilencePermissionBlockedRun(runId: string): void {
    if (!this.notifyRun(runId)) this.silencedRuns.delete(runId);
  }

  private async notifyForcedFailure(
    scheduleId: string,
    runId: string,
    errorMsg: string,
    extra?: { autoPaused: true; permissionBlocks: { count: number; tools: string[] } },
  ): Promise<void> {
    if (!this.notifyForcedFailureHook) return;
    try {
      await this.runInBackground(() => this.notifyForcedFailureHook!({
        scheduleId,
        runId,
        errorMsg,
        ...extra,
      }));
    } catch (err) {
      this.logger?.warn?.('scheduler: notifyForcedFailure hook threw', {
        scheduleId,
        runId,
        error: String(err),
      });
    }
  }

  private consumeAbandonedRun(runId: string): boolean {
    if (!this.abandonedRuns.has(runId)) return false;
    this.abandonedRuns.delete(runId);
    this.logger?.warn?.('scheduler: discarding late settle of force-released run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      runId,
    });
    return true;
  }
}

function replanWriteIdentity(row: Schedule): string {
  return JSON.stringify([
    row.scheduleRevision ?? 0,
    row.lastFiredAt ?? null,
    row.nextFireAt ?? null,
    row.status,
    row.recurring,
    row.manual ?? false,
    row.cronExpr ?? null,
    row.timezone ?? null,
    row.intervalMs ?? null,
    row.expireAt ?? null,
  ]);
}

function computeNextFireAt(
  schedule: Schedule,
  fromMs: number,
  options?: { ignorePersistedNextFireAt?: boolean; preserveRecentMisfire?: boolean },
): number | undefined {
  if (hasExpired(schedule, fromMs)) return undefined;
  if (schedule.manual) return undefined;
  if (!schedule.recurring && schedule.lastFiredAt !== undefined) return undefined;
  const nextCronAt = nextCronOrMonthlyFire(schedule.cronExpr, fromMs, schedule.timezone);
  const persistedNextAt = options?.ignorePersistedNextFireAt ? undefined : beforeDeadline(schedule, schedule.nextFireAt);
  if (
    schedule.recurring && schedule.preRunHook?.command?.trim() &&
    schedule.lastFinishedAt !== undefined && persistedNextAt !== undefined &&
    persistedNextAt > Math.max(fromMs, schedule.lastFinishedAt) &&
    persistedNextAt <= schedule.lastFinishedAt + MAX_NEXT_CHECK_AHEAD_MS
  ) {
    return persistedNextAt;
  }
  if (schedule.intervalMs !== undefined) {
    const intervalMs = schedule.intervalMs;
    const maxPreservedNextFireAt = fromMs + intervalMs + Math.floor(intervalMs / 2);
    if (
      persistedNextAt !== undefined &&
      persistedNextAt > fromMs &&
      persistedNextAt <= maxPreservedNextFireAt
    ) {
      return persistedNextAt;
    }
    const hasOverduePersistedNext = persistedNextAt !== undefined && persistedNextAt <= fromMs;
    if (!hasOverduePersistedNext) {
      const planned = (schedule.lastFinishedAt ?? schedule.createdAt) + intervalMs;
      if (planned > fromMs && planned <= fromMs + intervalMs) {
        return beforeDeadline(schedule, planned);
      }
    }
    const phaseAnchor =
      schedule.createdAt <= fromMs
        ? schedule.createdAt
        : (schedule.lastFinishedAt ?? schedule.createdAt);
    return beforeDeadline(schedule, nextIntervalFire(phaseAnchor, intervalMs, fromMs));
  }
  if (
    options?.preserveRecentMisfire &&
    persistedNextAt !== undefined &&
    Number.isFinite(persistedNextAt) &&
    persistedNextAt > 0 &&
    persistedNextAt <= fromMs &&
    fromMs - persistedNextAt <= STARTUP_MISFIRE_GRACE_MS &&
    (schedule.lastFiredAt === undefined || schedule.lastFiredAt < persistedNextAt) &&
    nextCronOrMonthlyFire(schedule.cronExpr, persistedNextAt - 1, schedule.timezone) === persistedNextAt
  ) {
    return persistedNextAt;
  }
  return beforeDeadline(schedule, nextCronAt);
}

function normalizeExpireAt(value: number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new Error('expireAt must be a valid Unix millisecond timestamp');
  }
  return value;
}

function scriptCapabilitiesEquals(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

function hasExpired(schedule: { expireAt?: number | null }, now: number): boolean {
  return schedule.expireAt != null && now >= schedule.expireAt;
}

function beforeDeadline(schedule: { expireAt?: number | null }, next: number | undefined): number | undefined {
  return next !== undefined && schedule.expireAt != null && next >= schedule.expireAt ? undefined : next;
}

function defaultGenerateId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
